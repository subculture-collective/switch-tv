//! The HTTP origin: our multivariant playlist, and MediaMTX's media playlists,
//! parts and segments with their times moved onto the capture clock.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime};

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use tokio::process::Command;

use crate::catalog::{self, Rendition};
use crate::{Config, hls, mp4};

/// How long after the source rendition is ready the multivariant playlist waits
/// for the others before listing those that are.
const GATHER: Duration = Duration::from_secs(10);

/// A rendition being copied, and the capture time of its presentation time zero.
#[derive(Clone)]
pub struct Served {
    pub rendition: Rendition,
    pub zero: Option<SystemTime>,
}

/// A live stream's renditions.
pub struct Status {
    /// Its ladder has appeared, or it gets none.
    pub laddered: bool,
    pub renditions: Vec<Served>,
}

/// How one MediaMTX path's timeline relates to MoQ's.
#[derive(Clone)]
pub struct Calibration {
    pub at: Instant,
    /// The prefix MediaMTX gives the files of one run of its muxer.
    pub instance: String,
    /// What to add to its timestamps, in 90 kHz ticks, to get MoQ's.
    pub shift: i64,
}

pub struct App {
    pub config: Config,
    secret: String,
    http: reqwest::Client,
    statuses: RwLock<HashMap<String, Status>>,
    audio_bitrates: RwLock<HashMap<String, u64>>,
    calibrations: RwLock<HashMap<String, Calibration>>,
    /// Track timescales and segment start times, by MediaMTX path and file.
    timescales: Mutex<Cache<u32>>,
    starts: Mutex<Cache<i64>>,
}

/// Facts about files, which never change under one name. Cleared when full.
struct Cache<T>(HashMap<String, T>);

impl<T: Copy> Cache<T> {
    fn get(&self, key: &str) -> Option<T> {
        self.0.get(key).copied()
    }

    fn put(&mut self, key: String, value: T) {
        if self.0.len() >= 1024 {
            self.0.clear();
        }
        self.0.insert(key, value);
    }
}

/// A time in a track's timescale as 90 kHz ticks.
pub fn ticks(time: i64, timescale: u32) -> i64 {
    convert(time, timescale, 90_000)
}

fn convert(time: i64, from: u32, to: u32) -> i64 {
    let scaled = i128::from(time) * i128::from(to);
    let half = i128::from(from) / 2;
    (scaled + half).div_euclid(i128::from(from)) as i64
}

/// The capture time `ticks` of 90 kHz after `zero`.
fn after(zero: SystemTime, ticks: i64) -> Option<SystemTime> {
    let ticks = u64::try_from(ticks).ok()?;
    zero.checked_add(Duration::from_micros(ticks.checked_mul(100)? / 9))
}

impl App {
    pub fn new(config: Config, secret: String) -> Self {
        Self {
            config,
            secret,
            http: reqwest::Client::new(),
            statuses: RwLock::default(),
            audio_bitrates: RwLock::default(),
            calibrations: RwLock::default(),
            timescales: Mutex::new(Cache(HashMap::new())),
            starts: Mutex::new(Cache(HashMap::new())),
        }
    }

    /// The `moq` command, subscribed to one broadcast on the relay.
    pub fn moq(&self, broadcast: &str) -> Command {
        let mut command = Command::new(&self.config.moq);
        command
            // QUIC only, as the transcoder: a WebSocket fallback that later moves
            // to QUIC cuts the subscription off.
            .args(["--connect", &self.config.relay_url])
            .arg("--connect-websocket-enabled=false")
            .args(["--broadcast", broadcast])
            // moq refuses to start with an unknown MOQ_* variable.
            .env_remove("MOQ_BIN")
            .env("RUST_LOG", "warn")
            .stdin(Stdio::null())
            .kill_on_drop(true);
        command
    }

    pub fn set_status(&self, stream: &str, status: Option<Status>) {
        let mut statuses = write(&self.statuses);
        match status {
            Some(status) => statuses.insert(stream.to_owned(), status),
            None => statuses.remove(stream),
        };
    }

    pub fn set_audio_bitrate(&self, stream: &str, bitrate: u64) {
        write(&self.audio_bitrates).insert(stream.to_owned(), bitrate);
    }

    pub fn set_calibration(&self, path: &str, calibration: Option<Calibration>) {
        let mut calibrations = write(&self.calibrations);
        match calibration {
            Some(calibration) => calibrations.insert(path.to_owned(), calibration),
            None => calibrations.remove(path),
        };
    }

    fn calibration(&self, path: &str) -> Option<Calibration> {
        read(&self.calibrations).get(path).cloned()
    }

    /// The capture time of presentation time zero of a stream's rendition.
    pub fn zero(&self, stream: &str, rendition: &str) -> Option<SystemTime> {
        read(&self.statuses)
            .get(stream)?
            .renditions
            .iter()
            .find(|served| served.rendition.name == rendition)?
            .zero
    }

    async fn mediamtx(&self, file: &str) -> Result<reqwest::Response, reqwest::Error> {
        self.http
            .get(format!(
                "http://127.0.0.1:{}/{file}",
                self.config.mediamtx_hls
            ))
            .bearer_auth(&self.secret)
            // A blocking playlist reload is held for a few segments at most.
            .timeout(Duration::from_secs(15))
            .send()
            .await
    }

    pub async fn mediamtx_listens(&self) -> bool {
        self.mediamtx("").await.is_ok()
    }

    pub async fn mediamtx_bytes(&self, file: &str) -> Option<Bytes> {
        let response = self.mediamtx(file).await.ok()?;
        response.error_for_status().ok()?.bytes().await.ok()
    }

    pub async fn mediamtx_text(&self, file: &str) -> Option<String> {
        String::from_utf8(self.mediamtx_bytes(file).await?.into()).ok()
    }

    /// MediaMTX's multivariant playlist of one path.
    pub async fn index(&self, path: &str) -> Option<hls::Index> {
        hls::parse_index(&self.mediamtx_text(&format!("{path}/index.m3u8")).await?)
    }

    /// Which run of MediaMTX's muxer a path is on.
    pub async fn instance(&self, path: &str) -> Option<String> {
        let video = self.index(path).await?.video_uri;
        let playlist = self.mediamtx_text(&format!("{path}/{video}")).await?;
        Some(hls::map_uri(&playlist)?.split('_').next()?.to_owned())
    }

    /// The timescale of a part or segment, from its track's initialization segment.
    pub async fn timescale(&self, path: &str, file: &str) -> Option<u32> {
        let name = file.split('?').next()?;
        let init = format!("{path}/{}_init.mp4", name.rsplit_once('_')?.0);
        if let Some(known) = lock(&self.timescales).get(&init) {
            return Some(known);
        }
        let timescale = mp4::timescale(&self.mediamtx_bytes(&init).await?)?;
        lock(&self.timescales).put(init, timescale);
        Some(timescale)
    }

    /// When a part or segment starts, in MediaMTX's own 90 kHz ticks.
    async fn start(&self, path: &str, file: &str) -> Option<i64> {
        let key = format!("{path}/{file}");
        if let Some(known) = lock(&self.starts).get(&key) {
            return Some(known);
        }
        let media = self.mediamtx_bytes(&key).await?;
        let start = mp4::start_of_presentation(&media)?;
        let start = ticks(start, self.timescale(path, file).await?);
        lock(&self.starts).put(key, start);
        Some(start)
    }

    /// The stream's multivariant playlist, once its renditions can be served.
    async fn multivariant(&self, stream: &str) -> Option<String> {
        let (paths, laddered) = {
            let statuses = read(&self.statuses);
            let status = statuses.get(stream)?;
            let paths: Vec<(String, String)> = status
                .renditions
                .iter()
                .map(|served| {
                    let name = served.rendition.name.clone();
                    let path = format!("{stream}/{name}");
                    (name, path)
                })
                .collect();
            (paths, status.laddered)
        };
        let mut ready = Vec::new();
        let mut source_since = None;
        for (name, path) in &paths {
            let Some(calibration) = self.calibration(path) else {
                continue;
            };
            if let Some(index) = self.index(path).await {
                if name == "source" {
                    source_since = Some(calibration.at);
                }
                ready.push((name.clone(), index));
            }
        }
        // Players read this playlist once, so it waits to be whole.
        let whole = laddered && ready.len() == paths.len();
        if !(whole || source_since?.elapsed() >= GATHER) {
            return None;
        }
        source_since?;
        // The source first, then the rungs from the tallest down.
        let order = |name: &str| paths.iter().position(|(n, _)| n == name);
        ready.sort_by_key(|(name, _)| (name != "source", order(name)));
        let audio = read(&self.audio_bitrates).get(stream).copied();
        Some(hls::multivariant(&ready, audio.unwrap_or(0)))
    }

    /// One file of one rendition, from MediaMTX.
    async fn rendition_file(&self, path: &str, file: &str, query: Option<&str>) -> Response {
        let Some((stream, name)) = path.rsplit_once('/') else {
            return not_found();
        };
        let Some(calibration) = self.calibration(path) else {
            return not_found();
        };
        let playlist = file.ends_with("_stream.m3u8");
        let media =
            file.ends_with(".mp4") && file.starts_with(&format!("{}_", calibration.instance));
        if !(playlist || media) || !safe(file) {
            return not_found();
        }
        let upstream = match query {
            Some(query) => format!("{path}/{file}?{query}"),
            None => format!("{path}/{file}"),
        };
        let Ok(response) = self.mediamtx(&upstream).await else {
            return StatusCode::BAD_GATEWAY.into_response();
        };
        let status = response.status();
        let mut headers = HeaderMap::new();
        for wanted in [header::CONTENT_TYPE, header::CACHE_CONTROL] {
            if let Some(value) = response.headers().get(wanted.as_str())
                && let Ok(value) = header::HeaderValue::from_bytes(value.as_bytes())
            {
                headers.insert(wanted, value);
            }
        }
        let Ok(body) = response.bytes().await else {
            return StatusCode::BAD_GATEWAY.into_response();
        };
        if status != reqwest::StatusCode::OK {
            let status = StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            return (status, body).into_response();
        }
        let body = if playlist {
            let Ok(text) = std::str::from_utf8(&body) else {
                return StatusCode::BAD_GATEWAY.into_response();
            };
            // A new run of the muxer has a timeline of its own: wait for its
            // calibration rather than serve it with the old one.
            let run = hls::map_uri(text).and_then(|uri| uri.split('_').next());
            if run != Some(&calibration.instance) {
                return not_found();
            }
            let zero = self.zero(stream, name);
            let mut dates = HashMap::new();
            for uri in hls::dated(text) {
                let date = match (zero, self.start(path, uri).await) {
                    (Some(zero), Some(start)) => after(zero, start + calibration.shift)
                        .filter(|&date| catalog::plausible(date, SystemTime::now())),
                    _ => None,
                };
                // With no capture clock to go by, MediaMTX's arrival time stays.
                dates.extend(date.map(|date| (uri, date)));
            }
            Body::from(hls::redate(text, |uri| dates.get(uri).copied()))
        } else if file.ends_with("_init.mp4") {
            Body::from(body)
        } else {
            let Some(timescale) = self.timescale(path, file).await else {
                return StatusCode::BAD_GATEWAY.into_response();
            };
            let mut media = body.to_vec();
            mp4::shift(&mut media, convert(calibration.shift, 90_000, timescale));
            Body::from(media)
        };
        (headers, body).into_response()
    }
}

fn read<T>(lock: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn write<T>(lock: &RwLock<T>) -> std::sync::RwLockWriteGuard<'_, T> {
    lock.write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock<T>(lock: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A file name of MediaMTX's, with nothing that could reach another path.
fn safe(file: &str) -> bool {
    !file.starts_with('.')
        && file
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_-.".contains(c))
}

fn not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

pub fn router(app: Arc<App>) -> Router {
    Router::new().fallback(handle).with_state(app)
}

/// `/<stream>/index.m3u8` is the stream; `/<stream>/<rendition>/<file>` is one
/// of its renditions.
async fn handle(State(app): State<Arc<App>>, method: Method, uri: Uri) -> Response {
    let mut response = if method != Method::GET && method != Method::HEAD {
        StatusCode::METHOD_NOT_ALLOWED.into_response()
    } else if let Some((directory, file)) = uri.path().trim_start_matches('/').rsplit_once('/') {
        let streams = &app.config.streams;
        if file == "index.m3u8" && streams.iter().any(|s| s.name == directory) {
            match app.multivariant(directory).await {
                Some(playlist) => (
                    [
                        (header::CONTENT_TYPE, "application/vnd.apple.mpegurl"),
                        (header::CACHE_CONTROL, "max-age=1"),
                    ],
                    playlist,
                )
                    .into_response(),
                None => not_found(),
            }
        } else {
            app.rendition_file(directory, file, uri.query()).await
        }
    } else {
        not_found()
    };
    // Players load the stream from pages on other origins, some of them
    // cross-origin isolated (web/vite.config.ts).
    let headers = response.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        header::HeaderValue::from_static("*"),
    );
    headers.insert(
        header::HeaderName::from_static("cross-origin-resource-policy"),
        header::HeaderValue::from_static("cross-origin"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_between_timescales() {
        assert_eq!(ticks(48_000, 48_000), 90_000);
        assert_eq!(ticks(1_024, 48_000), 1_920);
        assert_eq!(convert(-900_000, 90_000, 48_000), -480_000);
    }

    #[test]
    fn dates_capture_ticks_from_the_clock() {
        let zero = humantime::parse_rfc3339("2026-12-04T23:45:27.793536Z").unwrap();
        let date = after(zero, 90_000 * 2).unwrap();
        assert_eq!(
            humantime::format_rfc3339_millis(date).to_string(),
            "2026-12-04T23:45:29.793Z"
        );
        assert_eq!(after(zero, -1), None);
    }

    #[test]
    fn refuses_names_that_reach_elsewhere() {
        assert!(safe("ab_video1_part1.mp4"));
        assert!(!safe(".."));
        assert!(!safe("a%2f..%2fb.mp4"));
    }
}
