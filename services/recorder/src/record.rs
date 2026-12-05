//! Records each rendition of a live stream: `moq export fmp4` cut into CMAF
//! segments at keyframes, uploaded with an index of their capture times.

use std::collections::HashSet;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::process::Command;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};

use crate::catalog::{self, Kind, Rendition};
use crate::mp4::{self, Timing, Track};
use crate::s3::Store;

/// How often a rendition's index is rewritten while it records. Segments carry
/// their own times too, so a restart finds those written since.
const INDEX_EVERY: Duration = Duration::from_secs(60);

/// Segments waiting for upload, per rendition. When the store falls this far
/// behind, the export waits, and the relay skips what it cannot hold.
const QUEUE: usize = 64;

pub struct Config {
    pub relay_url: String,
    pub moq: std::path::PathBuf,
    pub prefix: String,
    pub segment: Duration,
    pub streams: Vec<Stream>,
}

pub struct Stream {
    pub name: String,
    pub source_only: bool,
}

pub struct App {
    pub config: Config,
    pub store: Store,
    /// Turns true when the recorder is asked to stop.
    pub stop: watch::Receiver<bool>,
}

impl App {
    fn moq(&self, broadcast: &str) -> Command {
        let mut command = Command::new(&self.config.moq);
        command
            // QUIC only, as the packager and transcoder use it.
            .args(["--connect", &self.config.relay_url])
            .arg("--connect-websocket-enabled=false")
            .args(["--broadcast", broadcast])
            // moq refuses to start with an unknown MOQ_* variable, and needs no
            // store credentials.
            .env_remove("MOQ_BIN")
            .env_remove("AWS_ACCESS_KEY_ID")
            .env_remove("AWS_SECRET_ACCESS_KEY")
            .env("RUST_LOG", "warn")
            .stdin(Stdio::null())
            .kill_on_drop(true);
        command
    }

    fn stopping(&self) -> bool {
        *self.stop.borrow()
    }
}

/// Starts a recording of every rendition a stream's catalogs list, and keeps
/// recording them until the recorder stops. Returns once every rendition has
/// written what it had.
pub async fn supervise(app: Arc<App>, index: usize) {
    let stream = &app.config.streams[index];
    let ladder_name = format!("{}/transcode.hang", stream.name);
    let mut running: Vec<(String, JoinHandle<()>)> = Vec::new();
    // A recording's name, for a publisher that gives no clock.
    let mut unclocked: Option<String> = None;
    let mut stop = app.stop.clone();
    while !app.stopping() {
        running.retain(|(_, task)| !task.is_finished());
        if let Some(source) = fetch_catalog(&app, &stream.name, Duration::from_secs(3)).await {
            let recording = match catalog::clock(&source) {
                Some(zero) => compact(zero),
                None => unclocked
                    .get_or_insert_with(|| compact(SystemTime::now()))
                    .clone(),
            };
            let ladder = match stream.source_only {
                true => None,
                false => fetch_catalog(&app, &ladder_name, Duration::from_secs(2)).await,
            };
            for rendition in catalog::renditions(&stream.name, &source, ladder.as_ref()) {
                let folder = format!(
                    "{}{}/{recording}/{}/",
                    app.config.prefix, stream.name, rendition.name
                );
                if running.iter().any(|(f, _)| *f == folder) || app.stopping() {
                    continue;
                }
                let from = match rendition.broadcast == stream.name {
                    true => Some(&source),
                    false => ladder.as_ref(),
                };
                let zero = from.and_then(catalog::clock);
                let task = tokio::spawn(record(app.clone(), folder.clone(), rendition, zero));
                running.push((folder, task));
            }
        } else {
            unclocked = None;
        }
        tokio::select! {
            () = sleep(Duration::from_secs(1)) => {}
            _ = stop.wait_for(|stopping| *stopping) => {}
        }
    }
    for (_, task) in running {
        let _ = task.await;
    }
}

/// 2026-12-05T21:11:35.123456Z becomes 20261205T211135.123456Z.
fn compact(time: SystemTime) -> String {
    humantime::format_rfc3339_micros(time)
        .to_string()
        .chars()
        .filter(|c| !matches!(c, '-' | ':'))
        .collect()
}

enum Upload {
    Segment(Segment),
    /// Writes the index; `ended` when the broadcast finished.
    Finish {
        ended: bool,
    },
}

struct Segment {
    init: Arc<Vec<u8>>,
    track: Track,
    timing: Timing,
    media: Vec<u8>,
    zero: Option<SystemTime>,
}

/// Records one rendition until its broadcast ends or the recorder stops.
async fn record(app: Arc<App>, folder: String, rendition: Rendition, zero: Option<SystemTime>) {
    let index = match resume(&app.store, &folder, &rendition).await {
        Ok(index) => index,
        Err(error) => {
            eprintln!("recorder: {folder}: {error}");
            sleep(Duration::from_secs(3)).await;
            return;
        }
    };
    let recorded = recorded_until(&index);
    let (queue, waiting) = mpsc::channel(QUEUE);
    let uploader = tokio::spawn(upload(app.clone(), folder.clone(), index, waiting));
    let (media, ended) = copy(&app, &folder, &rendition, zero, recorded, &queue).await;
    if media {
        let _ = queue.send(Upload::Finish { ended }).await;
    }
    drop(queue);
    let _ = uploader.await;
    if !media {
        // A publisher can keep a finished broadcast readable for a while; its
        // export then ends at once. Wait before the supervisor tries again.
        sleep(Duration::from_secs(3)).await;
    }
}

/// Reads one export and queues its segments, leaving out media captured before
/// `recorded`. Returns whether it held any media, and whether the broadcast
/// ended (rather than the recorder stopping).
async fn copy(
    app: &App,
    folder: &str,
    rendition: &Rendition,
    zero: Option<SystemTime>,
    recorded: Option<SystemTime>,
    queue: &mpsc::Sender<Upload>,
) -> (bool, bool) {
    let mut export = app.moq(&rendition.broadcast);
    export.arg("export");
    match rendition.kind {
        Kind::Video => export.args(["--video-name", &rendition.track, "--audio", "off"]),
        Kind::Audio => export.args(["--video", "off", "--audio-name", &rendition.track]),
    };
    let mut export = match export
        // The default --max-delay: the export holds each group of a rung until
        // that delay passes, and at 10 s it fell behind and skipped groups.
        .arg("fmp4")
        .stdout(Stdio::piped())
        .spawn()
    {
        Ok(export) => export,
        Err(error) => {
            eprintln!("recorder: {folder}: start moq: {error}");
            return (false, false);
        }
    };
    let Some(mut output) = export.stdout.take() else {
        return (false, false);
    };
    let mut stop = app.stop.clone();
    let mut init = Vec::new();
    let mut track = None;
    let mut init_shared = Arc::new(Vec::new());
    let mut moof: Option<(Vec<u8>, Timing)> = None;
    let mut current: Option<Segment> = None;
    let mut media = false;
    let target = app.config.segment;
    let stopped = loop {
        let next = tokio::select! {
            next = mp4::next_box(&mut output) => next,
            _ = stop.wait_for(|stopping| *stopping) => break true,
        };
        let (kind, data) = match next {
            Ok(Some(found)) => found,
            Ok(None) => break false,
            Err(error) => {
                eprintln!("recorder: {folder}: {error}");
                break false;
            }
        };
        match &kind {
            b"ftyp" => {
                init = data;
                track = None;
            }
            b"moov" => {
                init.extend(data);
                track = mp4::track(&init);
                init_shared = Arc::new(std::mem::take(&mut init));
                if !media {
                    println!(
                        "recorder: {folder} <- {} {}",
                        rendition.broadcast, rendition.track
                    );
                }
            }
            b"moof" => {
                moof = track.and_then(|track| mp4::timing(&data, track).map(|t| (data, t)));
            }
            b"mdat" => {
                let (Some((header, timing)), Some(track)) = (moof.take(), track) else {
                    continue;
                };
                // A restarted export begins with groups the relay still holds,
                // which the recorder may have stored before it restarted.
                let captured = zero.and_then(|zero| {
                    zero.checked_add(Duration::from_micros(ticks_to_micros(
                        timing.start,
                        track.timescale,
                    )))
                });
                if let (Some(captured), Some(recorded)) = (captured, recorded)
                    && captured + Duration::from_millis(1) <= recorded
                {
                    continue;
                }
                media = true;
                let cut = current.as_ref().is_some_and(|segment| {
                    let length = timing.start.saturating_sub(segment.timing.start);
                    !Arc::ptr_eq(&segment.init, &init_shared)
                        || (timing.sync && length >= ticks(target, track.timescale))
                });
                if cut
                    && let Some(done) = current.take()
                    && queue.send(Upload::Segment(done)).await.is_err()
                {
                    break false;
                }
                match &mut current {
                    Some(segment) => {
                        segment.timing.duration =
                            timing.start + timing.duration - segment.timing.start.min(timing.start);
                        segment.media.extend(header);
                        segment.media.extend(data);
                    }
                    // A segment begins at a sync sample, so it plays on its own.
                    None if timing.sync => {
                        current = Some(Segment {
                            init: init_shared.clone(),
                            track,
                            timing,
                            media: [header, data].concat(),
                            zero,
                        });
                    }
                    None => {}
                }
            }
            _ => {}
        }
    };
    // What the export still had is a segment of its own, however short.
    if let Some(last) = current.take() {
        let _ = queue.send(Upload::Segment(last)).await;
    }
    // An export ends cleanly when the publisher finishes its broadcast, and
    // with an error when the broadcast is withdrawn at once, as ingest does.
    // Either way the broadcast has ended if its catalog is gone too.
    let ended = !stopped
        && match timeout(Duration::from_secs(5), export.wait()).await {
            Ok(Ok(status)) if status.success() => true,
            _ => fetch_catalog(app, &rendition.broadcast, Duration::from_secs(2))
                .await
                .is_none(),
        };
    println!(
        "recorder: {folder} {}",
        match ended {
            true => "ended",
            false => "stopped",
        }
    );
    (media, ended)
}

fn ticks(duration: Duration, timescale: u32) -> u64 {
    u64::try_from(duration.as_micros() * u128::from(timescale) / 1_000_000).unwrap_or(u64::MAX)
}

/// The rendition's index as it was left, with any segment uploaded after the
/// index was last written.
async fn resume(store: &Store, folder: &str, rendition: &Rendition) -> Result<Value, String> {
    let mut index = match store.get(&format!("{folder}index.json")).await? {
        Some(body) => serde_json::from_slice(&body).map_err(|e| format!("index.json: {e}"))?,
        None => json!({
            "broadcast": rendition.broadcast,
            "track": rendition.track,
            "kind": match rendition.kind {
                Kind::Video => "video",
                Kind::Audio => "audio",
            },
            "segments": [],
        }),
    };
    let segments = index["segments"]
        .as_array_mut()
        .ok_or("index.json has no segments")?;
    loop {
        let uri = segment_uri(segments.len() + 1);
        let Some(meta) = store.head(&format!("{folder}{uri}")).await? else {
            break;
        };
        let field = |name: &str| meta.iter().find(|(n, _)| n == name).map(|(_, v)| v.clone());
        let number = |name: &str| field(name).and_then(|v| v.parse::<u64>().ok());
        segments.push(json!({
            "uri": uri,
            "init": field("init"),
            "timescale": number("timescale"),
            "start": number("start"),
            "duration": number("duration"),
            "capture": field("capture"),
            "bytes": number("bytes"),
        }));
    }
    Ok(index)
}

/// When the media the index holds ends, by capture time.
fn recorded_until(index: &Value) -> Option<SystemTime> {
    let last = index["segments"].as_array()?.last()?;
    let capture = humantime::parse_rfc3339(last["capture"].as_str()?).ok()?;
    let micros = ticks_to_micros(
        last["duration"].as_u64()?,
        u32::try_from(last["timescale"].as_u64()?).ok()?,
    );
    capture.checked_add(Duration::from_micros(micros))
}

fn segment_uri(number: usize) -> String {
    format!("{number:06}.m4s")
}

/// Uploads a rendition's segments in order, retrying each until the store takes
/// it, and keeps its index.
async fn upload(
    app: Arc<App>,
    folder: String,
    mut index: Value,
    mut waiting: mpsc::Receiver<Upload>,
) {
    let store = &app.store;
    let mut inits = HashSet::new();
    let mut written = Instant::now();
    let mut unwritten = false;
    while let Some(next) = waiting.recv().await {
        let segment = match next {
            Upload::Segment(segment) => segment,
            Upload::Finish { ended } => {
                index["ended"] = json!(ended);
                write_index(store, &folder, &index).await;
                unwritten = false;
                continue;
            }
        };
        let init = format!("init-{}.mp4", &hex(&Sha256::digest(&*segment.init))[..16]);
        if inits.insert(init.clone()) {
            let key = format!("{folder}{init}");
            retry(&key, || {
                store.put(&key, segment.init.to_vec(), "video/mp4", &[])
            })
            .await;
        }
        let Some(segments) = index["segments"].as_array_mut() else {
            return;
        };
        let uri = segment_uri(segments.len() + 1);
        let Timing {
            start, duration, ..
        } = segment.timing;
        let timescale = segment.track.timescale;
        let capture = segment
            .zero
            .and_then(|zero| {
                zero.checked_add(Duration::from_micros(ticks_to_micros(start, timescale)))
            })
            .filter(|&capture| catalog::plausible(capture, SystemTime::now()))
            .map(|capture| humantime::format_rfc3339_micros(capture).to_string());
        let bytes = segment.media.len();
        let meta = [
            ("init", init.clone()),
            ("timescale", timescale.to_string()),
            ("start", start.to_string()),
            ("duration", duration.to_string()),
            ("capture", capture.clone().unwrap_or_default()),
            ("bytes", bytes.to_string()),
        ];
        let key = format!("{folder}{uri}");
        retry(&key, || {
            store.put(&key, segment.media.clone(), "video/iso.segment", &meta)
        })
        .await;
        segments.push(json!({
            "uri": uri,
            "init": init,
            "timescale": timescale,
            "start": start,
            "duration": duration,
            "capture": capture,
            "bytes": bytes,
        }));
        index["ended"] = json!(false);
        unwritten = true;
        if written.elapsed() >= INDEX_EVERY {
            write_index(store, &folder, &index).await;
            written = Instant::now();
            unwritten = false;
        }
    }
    if unwritten {
        write_index(store, &folder, &index).await;
    }
}

fn ticks_to_micros(ticks: u64, timescale: u32) -> u64 {
    u64::try_from(u128::from(ticks) * 1_000_000 / u128::from(timescale.max(1))).unwrap_or(u64::MAX)
}

async fn write_index(store: &Store, folder: &str, index: &Value) {
    let key = format!("{folder}index.json");
    let body = serde_json::to_vec_pretty(index).unwrap_or_default();
    retry(&key, || {
        store.put(&key, body.clone(), "application/json", &[])
    })
    .await;
}

/// Tries until the store takes it, waiting longer each time, up to 30 s.
async fn retry<F, Fut>(key: &str, mut attempt: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<(), String>>,
{
    let mut wait = Duration::from_millis(500);
    loop {
        match attempt().await {
            Ok(()) => return,
            Err(error) => eprintln!("recorder: {key}: {error}; again in {wait:?}"),
        }
        sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(30));
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

async fn fetch_catalog(app: &App, broadcast: &str, wait: Duration) -> Option<Value> {
    let fetch = app
        .moq(broadcast)
        .args(["fetch", "catalog.json"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // A fetch waits for a broadcast that is not there; the timeout drops it.
    let output = timeout(wait, fetch.wait_with_output()).await.ok()?.ok()?;
    serde_json::from_slice(&output.stdout).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_recordings_by_their_clock() {
        let zero = humantime::parse_rfc3339("2026-12-05T21:11:35.123456Z").unwrap();
        assert_eq!(compact(zero), "20261205T211135.123456Z");
    }

    #[test]
    fn knows_where_the_recording_left_off() {
        let index = json!({"segments": [
            {"capture": "2026-12-05T21:35:03.541969Z", "timescale": 30000, "duration": 120000},
        ]});
        assert_eq!(
            recorded_until(&index),
            humantime::parse_rfc3339("2026-12-05T21:35:07.541969Z").ok()
        );
        assert_eq!(recorded_until(&json!({"segments": []})), None);
        let unclocked = json!({"segments": [{"capture": null, "timescale": 1, "duration": 1}]});
        assert_eq!(recorded_until(&unclocked), None);
    }

    #[test]
    fn converts_between_timescales() {
        assert_eq!(ticks(Duration::from_secs(4), 30_000), 120_000);
        assert_eq!(ticks_to_micros(60_640, 30_000), 2_021_333);
        assert_eq!(segment_uri(12), "000012.m4s");
    }
}
