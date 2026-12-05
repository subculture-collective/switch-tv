//! Spike S5: publishes the chat service's accepted messages as MoQ tracks.
//!
//! It listens on the same NATS subject as the Centrifugo gateways, so both paths
//! branch at the chat service's one publish. Moderator deletes arrive on
//! `chatmod.<stream>` as `{"delete": "<message id>"}`; the chat service has no
//! moderation yet, so the test sends them itself.
//!
//! Three tracks carry the same chat in three layouts:
//!
//! - `log`: one group (one QUIC stream) per record; a delete is a record.
//!   `loglow` is a copy of it, so a viewer can subscribe at another priority.
//! - `window`: moq-json's sliding window of the last 50 records; a group's first
//!   frame restates the window, so a joiner reads only the newest group.
//! - `state`: moq-json's snapshot of the last 50 messages keyed by id; a delete
//!   removes the key and starts a new group. `statenow` is a copy of it that
//!   serves no superseded group.

use std::collections::VecDeque;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Context;
use futures_util::StreamExt;
use moq_net::frame::Frame;
use serde_json::{Map, Value, json};

/// As many messages as the chat service's history.
const HISTORY: usize = 50;
/// A new group after this many edits, so a joiner never replays more ops.
const EDITS_PER_GROUP: usize = 50;
/// How long a superseded group may still be served. The moq default is zero,
/// which would drop a chat message as soon as the next one overtakes it.
const MAX_AGE: Duration = Duration::from_secs(600);

fn info() -> moq_net::track::Info {
    moq_net::track::Info::default()
        .with_timescale(moq_net::Timescale::MICRO)
        .with_max_age(Some(MAX_AGE))
}

/// Strictly increasing wall-clock microseconds: on this revision a timed group is
/// named by its first timestamp, so two groups may not share one.
struct Clock(u64);

impl Clock {
    fn tick(&mut self) -> anyhow::Result<moq_net::Timestamp> {
        let now = u64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_micros())?;
        self.0 = now.max(self.0 + 1);
        Ok(moq_net::Timestamp::from_micros(self.0)?)
    }
}

struct Chat {
    clock: Clock,
    log: moq_net::track::Producer,
    log_low: moq_net::track::Producer,
    window: moq_json::window::Producer<Value>,
    window_len: usize,
    window_edits: usize,
    state: moq_json::snapshot::Producer<Value>,
    state_now: moq_json::snapshot::Producer<Value>,
    /// The messages in `state`, oldest first.
    recent: VecDeque<(String, Value)>,
    state_edits: usize,
}

impl Chat {
    /// Publishes a message, or a delete record, on every track.
    fn publish(&mut self, record: Value) -> anyhow::Result<()> {
        let at = self.clock.tick()?;
        let payload = bytes::Bytes::from(serde_json::to_vec(&record)?);
        self.log.write_frame(Frame::new(at, payload.clone()))?;
        self.log_low.write_frame(Frame::new(at, payload))?;

        if self.window_edits >= EDITS_PER_GROUP {
            self.window.cut()?;
            self.window_edits = 0;
        }
        self.window.push(&record, at)?;
        self.window_len += 1;
        if self.window_len > HISTORY {
            self.window.pop(1, at)?;
            self.window_len -= 1;
        }
        self.window_edits += 1;

        let deleted = record.get("delete").and_then(Value::as_str);
        let is_delete = deleted.is_some();
        if let Some(target) = deleted {
            self.recent.retain(|(id, _)| id != target);
        } else {
            let id = record["id"]
                .as_str()
                .context("message without id")?
                .to_owned();
            self.recent.push_back((id, record));
            if self.recent.len() > HISTORY {
                self.recent.pop_front();
            }
        }
        // A delete starts a new group, so a joiner's snapshot never held the message.
        if is_delete || self.state_edits >= EDITS_PER_GROUP {
            self.state.cut()?;
            self.state_now.cut()?;
            self.state_edits = 0;
        }
        let records: Map<String, Value> = self.recent.iter().cloned().collect();
        let at = self.clock.tick()?;
        let value = json!({ "records": records });
        self.state.update(&value, at)?;
        self.state_now.update(&value, at)?;
        self.state_edits += 1;
        Ok(())
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [relay, nats, broadcast, stream] = args.as_slice() else {
        anyhow::bail!("usage: s5-chat-bridge <relay-url> <nats-url> <broadcast> <chat-stream>");
    };

    let nats = async_nats::connect(nats).await.context("connect to NATS")?;
    let mut messages = nats.subscribe(format!("chat.{stream}")).await?;
    let mut deletes = nats.subscribe(format!("chatmod.{stream}")).await?;
    nats.flush().await?;

    let origin = moq_tokio::origin::spawn();
    let route = origin
        .route(broadcast.as_str(), moq_net::origin::RouteOptions::default())
        .context("announce broadcast")?;
    let track = |name: &str| {
        route
            .broadcast()
            .create_track(name, info())
            .context("track exists")
    };
    let mut chat = Chat {
        clock: Clock(0),
        log: track("log")?,
        log_low: track("loglow")?,
        window: moq_json::window::Producer::new(track("window")?, Default::default()),
        window_len: 0,
        window_edits: 0,
        state: moq_json::snapshot::Producer::new(track("state")?, Default::default()),
        state_now: moq_json::snapshot::Producer::new(
            route
                .broadcast()
                .create_track("statenow", info().with_max_age(Some(Duration::ZERO)))
                .context("track exists")?,
            Default::default(),
        ),
        recent: VecDeque::new(),
        state_edits: 0,
    };

    let client = moq_tokio::connect::Config::default().init(Default::default())?;
    let connection = client
        .with_publisher(&origin)
        .connect(url::Url::parse(relay)?)
        .await
        .context("connect to the relay")?;
    eprintln!("s5-chat-bridge: publishing chat.{stream} as {broadcast}");

    let closed = connection.closed();
    tokio::pin!(closed);
    loop {
        tokio::select! {
            result = &mut closed => return Ok(result?),
            Some(message) = messages.next() => chat.publish(serde_json::from_slice(&message.payload)?)?,
            Some(message) = deletes.next() => chat.publish(serde_json::from_slice(&message.payload)?)?,
            else => anyhow::bail!("NATS subscriptions ended"),
        }
    }
}
