//! Headless MoQ viewers for the load test (../load.mjs) and the probe
//! (deploy/probe): many subscribers in one process, each on a session of its
//! own. A viewer reads the broadcast's catalog, subscribes to its first video
//! and audio renditions at the live edge, as a player does, and decodes nothing.
//!
//! Usage: switch-tv-load-viewer --url <relay-url> --broadcast <name>
//!        --viewers <n> --ramp-ms <ms> --until-ms <unix-ms> [--bind <addr>]
//! A relay that needs a token gets it from LOAD_TOKEN, out of the process list.
//!
//! Prints one tab-separated line per event, which ../meter.mjs turns into figures:
//!   start <viewer> <unix-ms>
//!   media <viewer> <capture-unix-ms> <duration-ms> <arrival-unix-ms>
//!   error <viewer> <unix-ms> <message>

use std::io::Write;
use std::net::SocketAddr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Context;
use hang::catalog::{Clock, Container};
use moq_net::track;
use tokio::sync::mpsc;

/// How long a viewer waits for the relay, the broadcast and its catalog.
const JOIN_TIMEOUT: Duration = Duration::from_secs(15);
/// How long a late group is waited for before it is skipped: `moq export`'s default.
const MAX_DELAY: Duration = Duration::from_millis(500);
/// How long a viewer keeps media it has read. A session keeps 30 s by default,
/// which is about 20 MB a viewer; nothing here reads it twice.
const CACHE: Duration = Duration::from_secs(2);

type Lines = mpsc::UnboundedSender<String>;

#[derive(Clone)]
struct Args {
    url: String,
    broadcast: String,
    viewers: u32,
    ramp: Duration,
    until_ms: u64,
    /// The local address to dial from; the load test gives loopback.
    bind: Option<SocketAddr>,
}

fn parse(mut args: impl Iterator<Item = String>) -> anyhow::Result<Args> {
    let (mut url, mut broadcast, mut viewers, mut ramp_ms, mut until_ms) =
        (None, None, None, None, None);
    let mut bind = None;
    while let Some(flag) = args.next() {
        let value = args
            .next()
            .with_context(|| format!("{flag} needs a value"))?;
        match flag.as_str() {
            "--url" => url = Some(value),
            "--broadcast" => broadcast = Some(value),
            "--viewers" => viewers = Some(value.parse()?),
            "--ramp-ms" => ramp_ms = Some(value.parse()?),
            "--until-ms" => until_ms = Some(value.parse()?),
            "--bind" => bind = Some(value.parse()?),
            _ => anyhow::bail!("unknown flag {flag}"),
        }
    }
    Ok(Args {
        url: url.context("--url is required")?,
        broadcast: broadcast.context("--broadcast is required")?,
        viewers: viewers.context("--viewers is required")?,
        ramp: Duration::from_millis(ramp_ms.context("--ramp-ms is required")?),
        until_ms: until_ms.context("--until-ms is required")?,
        bind,
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = parse(std::env::args().skip(1))?;
    moq_tokio::crypto::install_default();

    let mut config = moq_tokio::connect::Config::default();
    config.bind = args.bind;
    // QUIC only: a viewer that fell back to WebSocket would measure another path.
    config.websocket.enabled = Some(false);
    if let Ok(token) = std::env::var("LOAD_TOKEN") {
        config.tokens = vec![token.try_into()?];
    }
    let client = config.init(Default::default())?.with_reconnect(false);

    let (lines, mut printed) = mpsc::unbounded_channel::<String>();
    let printer = std::thread::spawn(move || -> std::io::Result<()> {
        let mut out = std::io::BufWriter::new(std::io::stdout().lock());
        while let Some(line) = printed.blocking_recv() {
            writeln!(out, "{line}")?;
            if printed.is_empty() {
                out.flush()?;
            }
        }
        out.flush()
    });

    let mut viewers = tokio::task::JoinSet::new();
    for viewer in 0..args.viewers {
        let (client, args, lines) = (client.clone(), args.clone(), lines.clone());
        viewers.spawn(async move {
            tokio::time::sleep(args.ramp.mul_f64(viewer as f64 / args.viewers as f64)).await;
            let remaining = Duration::from_millis(args.until_ms.saturating_sub(now_ms()));
            let _ = lines.send(format!("start\t{viewer}\t{}", now_ms()));
            // Watching only ends early by failing.
            if let Ok(Err(error)) =
                tokio::time::timeout(remaining, watch(&client, &args, viewer, &lines)).await
            {
                let message = format!("{error:#}").replace(['\t', '\n'], " ");
                let _ = lines.send(format!("error\t{viewer}\t{}\t{message}", now_ms()));
            }
        });
    }
    drop(lines);
    while let Some(joined) = viewers.join_next().await {
        joined?;
    }
    // Tells the relay the sessions ended, rather than leaving it to time them out.
    client.close().await;
    printer.join().expect("the printer panicked")?;
    Ok(())
}

/// One viewer's session. Returns only with the reason it stopped receiving.
async fn watch(
    client: &moq_tokio::Client,
    args: &Args,
    viewer: u32,
    lines: &Lines,
) -> anyhow::Result<()> {
    let mut cache = moq_net::origin::Config::default();
    cache.pool = moq_net::cache::Pool::new(moq_net::cache::Config::default().with_expiry(CACHE));
    let origin = moq_tokio::origin::spawn_config(cache);
    let connection = client
        .clone()
        .with_subscriber(origin.clone())
        .connect(args.url.parse::<url::Url>()?);

    let (broadcast, video, audio, clock) = tokio::time::timeout(JOIN_TIMEOUT, async {
        let _ = connection.clone().await.context("failed to connect")?;
        let broadcast = origin
            .consume()
            .follow(args.broadcast.as_str(), None)?
            .available()
            .await
            .context("broadcast not found")?
            .context("broadcast went offline")?;
        let mut catalogs = hang::Catalog::<()>::subscribe(&broadcast)
            .await
            .context("no catalog")?;
        // The first catalogs of a new broadcast can be missing renditions or the clock.
        loop {
            let catalog = catalogs.next().await?.context("the catalog ended")?.value;
            let video = catalog.video.renditions.iter().next();
            let (Some((video, config)), Some(clock)) = (video, catalog.sync.clock) else {
                continue;
            };
            anyhow::ensure!(
                config.container == Container::Legacy,
                "only the legacy container is read"
            );
            let audio = catalog.audio.renditions.keys().next().cloned();
            return Ok((broadcast, video.clone(), audio, clock));
        }
    })
    .await
    .context("timed out joining")??;

    let video = read(&broadcast, &video, |frame| {
        let capture = capture_ms(&clock, frame)?;
        let _ = lines.send(format!("media\t{viewer}\t{capture:.1}\t0\t{}", now_ms()));
        Ok(())
    });
    // A viewer takes the sound too; only its failure is reported.
    let audio = async {
        match &audio {
            Some(track) => read(&broadcast, track, |_| Ok(())).await.context("audio"),
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        ended = video => ended.context("video"),
        ended = audio => ended,
    }
}

/// Follows a track at the live edge, calling `frame` with each frame as it
/// arrives. A group the relay gives up on is passed over, as a player does.
async fn read(
    broadcast: &moq_net::broadcast::Consumer,
    name: &str,
    mut frame: impl FnMut(hang::container::Frame) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let live = track::Start::Live {
        min: Some(Duration::ZERO),
        max: Some(MAX_DELAY),
    };
    let subscription = track::Subscription::default().with_ranges([track::Range::from(live)]);
    let mut track = broadcast
        .track(name)?
        .subscribe(subscription)
        .await?
        .ordered();
    while let Some(item) = track.next_item().await? {
        let track::Item::Group(mut group) = item else {
            continue;
        };
        // A group that fails part-way ends alone; the gap it leaves shows in the
        // capture times of the next one.
        while let Ok(Some(next)) = group.read_frame().await {
            let decoded = hang::container::Frame::decode(next.payload)?;
            // The importer ends a group with a bare timestamp.
            if !decoded.payload.is_empty() {
                frame(decoded)?;
            }
        }
    }
    anyhow::bail!("the track ended")
}

/// When a frame was captured, in Unix milliseconds, by the catalog's clock.
fn capture_ms(clock: &Clock, frame: hang::container::Frame) -> anyhow::Result<f64> {
    let since_epoch = clock.wall().as_micros()? as f64 + frame.timestamp.as_micros()? as f64;
    // The moq epoch, 2020-01-01T00:00:00Z.
    Ok(1_577_836_800_000.0 + since_epoch / 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_a_frame_by_the_catalog_clock() {
        // PTS zero was 1000 s after the moq epoch; the frame is 2.5 s after that.
        let micro = moq_net::Timescale::MICRO;
        let clock = Clock::new(moq_net::Timestamp::new(1_000_000_000, micro).unwrap()).unwrap();
        let frame = hang::container::Frame {
            timestamp: moq_net::Timestamp::new(2_500_000, micro).unwrap(),
            payload: Default::default(),
        };
        assert_eq!(capture_ms(&clock, frame).unwrap(), 1_577_837_802_500.0);
    }

    #[test]
    fn needs_every_flag() {
        let args = "--url http://relay --broadcast a.hang --viewers 3 --ramp-ms 10 --until-ms 20";
        let parsed = parse(args.split(' ').map(String::from)).unwrap();
        assert_eq!((parsed.viewers, parsed.until_ms), (3, 20));
        assert_eq!(parsed.bind, None);
        assert!(parse(["--url".into(), "x".into()].into_iter()).is_err());
    }
}
