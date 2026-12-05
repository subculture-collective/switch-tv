//! One copy pipeline per rendition, `moq export fmp4 | ffmpeg -c copy` into
//! MediaMTX, started and stopped as the stream's catalogs say.

use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use base64::Engine;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};

use crate::catalog::{self, Rendition};
use crate::origin::{App, Calibration, Served, Status, ticks};
use crate::{hls, mp4};

/// How long a segment's date, which MediaMTX takes from the media's arrival, may
/// differ from the capture time of the keyframe matched in it. Tells apart two
/// identical keyframes of a still picture.
const EARLY: Duration = Duration::from_millis(500);
const LATE: Duration = Duration::from_millis(1500);

/// How long a rendition whose broadcast finished waits to be copied again. A
/// publisher can keep a finished broadcast readable for a while (`moq import
/// srt` does for 30 s unless given `--linger 0s`, as services/ingest gives it),
/// and a copy of it ends at once.
const RETRY: Duration = Duration::from_secs(3);

/// Keeps the renditions of one configured stream flowing into MediaMTX.
pub async fn supervise(app: Arc<App>, index: usize) {
    let stream = &app.config.streams[index];
    let ladder_name = format!("{}/transcode.hang", stream.name);
    let mut running: Vec<(Served, JoinHandle<()>)> = Vec::new();
    loop {
        running.retain(|(_, task)| !task.is_finished());
        // Whether the ladder has appeared, or the stream gets none.
        let mut laddered = stream.source_only;
        if let Some(source) = fetch_catalog(&app, &stream.name, Duration::from_secs(3)).await {
            let ladder = match stream.source_only {
                true => None,
                false => fetch_catalog(&app, &ladder_name, Duration::from_secs(2)).await,
            };
            laddered |= ladder.is_some();
            let desired: Vec<Served> = catalog::renditions(&stream.name, &source, ladder.as_ref())
                .into_iter()
                .map(|rendition| {
                    let from = match rendition.broadcast == stream.name {
                        true => Some(&source),
                        false => ladder.as_ref(),
                    };
                    Served {
                        zero: from.and_then(catalog::clock),
                        rendition,
                    }
                })
                .collect();
            // Stop what a catalog read just now no longer lists. A catalog that
            // could not be read stops nothing: an export ends with its broadcast.
            running.retain_mut(|(served, task)| {
                let read = served.rendition.broadcast == stream.name || ladder.is_some();
                let listed = desired.iter().find(|d| d.rendition == served.rendition);
                match listed {
                    Some(now) => served.zero = now.zero,
                    None if read => task.abort(),
                    None => {}
                }
                listed.is_some() || !read
            });
            for served in desired {
                let name = &served.rendition.name;
                if running.iter().all(|(r, _)| &r.rendition.name != name) {
                    let task = tokio::spawn(pipeline(
                        app.clone(),
                        stream.name.clone(),
                        served.rendition.clone(),
                    ));
                    running.push((served, task));
                }
            }
            app.set_audio_bitrate(&stream.name, catalog::audio_bitrate(&source));
        }
        laddered |= running
            .iter()
            .any(|(r, _)| r.rendition.broadcast == ladder_name);
        let status = (!running.is_empty()).then(|| Status {
            laddered,
            renditions: running.iter().map(|(served, _)| served.clone()).collect(),
        });
        app.set_status(&stream.name, status);
        sleep(Duration::from_secs(1)).await;
    }
}

/// Copies one rendition into MediaMTX until its broadcast ends, and calibrates
/// it so that the origin can serve it.
async fn pipeline(app: Arc<App>, stream: String, rendition: Rendition) {
    let path = format!("{stream}/{}", rendition.name);
    // Withdraws the rendition however this task ends, an abort included.
    let _withdraw = Withdraw(&app, &path);
    let (mut export, mut copy) = match start_copy(&app, &path, &rendition) {
        Ok(children) => children,
        Err(error) => {
            eprintln!("packager: {path}: {error}");
            return;
        }
    };
    println!(
        "packager: {path} <- {} {}",
        rendition.broadcast, rendition.track
    );
    let finished = tokio::select! {
        status = export.wait() => {
            // Let ffmpeg pass on what it still holds.
            let _ = timeout(Duration::from_secs(2), copy.wait()).await;
            status.is_ok_and(|status| status.success())
        }
        _ = copy.wait() => false,
        () = keep_calibrated(&app, &stream, &path, &rendition) => false,
    };
    println!("packager: {path} stopped");
    if finished {
        // Withdrawn now; the supervisor starts it again once this task ends.
        app.set_calibration(&path, None);
        sleep(RETRY).await;
    }
}

struct Withdraw<'a>(&'a App, &'a str);

impl Drop for Withdraw<'_> {
    fn drop(&mut self) {
        self.0.set_calibration(self.1, None);
    }
}

/// `moq export` of one video rendition, with the sound if it carries it,
/// remuxed by ffmpeg (no re-encode) into MediaMTX over SRT. Spike S3 exported
/// MPEG-TS, but `export ts` cannot select a rendition, and the ladder's catalog
/// lists several.
fn start_copy(app: &App, path: &str, rendition: &Rendition) -> Result<(Child, Child), String> {
    let mut export = app.moq(&rendition.broadcast);
    export.args(["export", "--video-name", &rendition.track]);
    if !rendition.audio {
        export.args(["--audio", "off"]);
    }
    let mut export = export
        // One fragment a frame: the default holds each group of one second.
        .args(["fmp4", "--fragment-duration", "1ms"])
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|e| format!("start moq: {e}"))?;
    let media: Stdio = export
        .stdout
        .take()
        .ok_or("moq has no output")?
        .try_into()
        .map_err(|e| format!("pipe moq into ffmpeg: {e}"))?;
    let copy = Command::new("ffmpeg")
        // Errors only: the bitstream filter warns about the empty parameter sets
        // of an `avc3` rendition, which carries them in the stream instead.
        .args(["-hide_banner", "-loglevel", "error", "-fflags", "nobuffer"])
        // Keeps the timestamps' spacing, gaps included, as they were captured.
        .args(["-copyts", "-f", "mp4", "-i", "pipe:0"])
        .args(["-map", "0:v:0", "-map", "0:a?"])
        .args(["-c", "copy", "-f", "mpegts"])
        .arg(format!(
            "srt://127.0.0.1:{}?streamid=publish:{path}&latency=120000",
            app.config.mediamtx_srt
        ))
        .stdin(media)
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("start ffmpeg: {e}"))?;
    Ok((export, copy))
}

/// Calibrates a rendition, and again whenever MediaMTX starts cutting it anew.
async fn keep_calibrated(app: &App, stream: &str, path: &str, rendition: &Rendition) {
    loop {
        if let Some(calibration) = calibrate(app, stream, path, rendition).await {
            let instance = calibration.instance.clone();
            app.set_calibration(path, Some(calibration));
            println!("packager: {path} ready");
            loop {
                sleep(Duration::from_secs(2)).await;
                if app.instance(path).await.is_some_and(|now| now != instance) {
                    break;
                }
            }
            app.set_calibration(path, None);
        }
        sleep(Duration::from_millis(500)).await;
    }
}

/// MediaMTX counts a path's timestamps from wherever it joined. A keyframe is
/// copied byte for byte, so finding one from the relay in MediaMTX's parts gives
/// the difference between its timeline and MoQ's.
async fn calibrate(
    app: &App,
    stream: &str,
    path: &str,
    rendition: &Rendition,
) -> Option<Calibration> {
    let index = app.index(path).await?;
    let (captured, tail) = newest_keyframe(app, rendition).await?;
    // Time for the keyframe to reach a part of MediaMTX's.
    sleep(Duration::from_millis(700)).await;
    let playlist = app
        .mediamtx_text(&format!("{path}/{}", index.video_uri))
        .await?;
    let zero = app.zero(stream, &rendition.name);
    let capture = zero
        .and_then(|zero| zero.checked_add(Duration::from_micros(captured)))
        .filter(|&capture| catalog::plausible(capture, SystemTime::now()));
    for (part, arrived) in hls::independent_parts(&playlist) {
        let media = app.mediamtx_bytes(&format!("{path}/{part}")).await?;
        let Some(found) = mp4::presentation_time_of(&media, &tail) else {
            continue;
        };
        if let Some(capture) = capture {
            let near = arrived
                .is_some_and(|arrived| arrived >= capture - EARLY && arrived <= capture + LATE);
            if !near {
                continue;
            }
        }
        let timescale = app.timescale(path, part).await?;
        // The relay's timestamps are in microseconds.
        let captured = i64::try_from((u128::from(captured) * 9 + 50) / 100).ok()?;
        return Some(Calibration {
            at: Instant::now(),
            instance: hls::map_uri(&playlist)?.split('_').next()?.to_owned(),
            shift: captured - ticks(found, timescale),
        });
    }
    None
}

/// The presentation time, in microseconds, of the keyframe that opens the newest
/// group of a rendition, and the last bytes of its picture.
async fn newest_keyframe(app: &App, rendition: &Rendition) -> Option<(u64, Vec<u8>)> {
    let mut fetch = app
        .moq(&rendition.broadcast)
        .args(["fetch", "--json", &rendition.track])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // The newest group is usually still open, so only its first frame is read.
    let mut lines = BufReader::new(fetch.stdout.take()?).lines();
    let line = timeout(Duration::from_secs(3), lines.next_line())
        .await
        .ok()?
        .ok()??;
    keyframe(&line)
}

/// Reads one line of `moq fetch --json`: a hang "legacy" frame is its timestamp,
/// a QUIC varint, and the picture.
fn keyframe(line: &str) -> Option<(u64, Vec<u8>)> {
    let frame: Value = serde_json::from_str(line).ok()?;
    if frame["frame"] != 0 {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(frame["payload"].as_str()?)
        .ok()?;
    let length = 1usize << (bytes.first()? >> 6);
    let timestamp = bytes
        .get(1..length)?
        .iter()
        .fold(u64::from(bytes[0] & 0x3f), |value, &b| {
            value << 8 | u64::from(b)
        });
    let picture = &bytes[length..];
    // Long enough to be this picture's alone. Both Annex B and length-prefixed
    // pictures end in their last slice, which the copy leaves as it is.
    let tail = &picture[picture.len().saturating_sub(256)..];
    (!tail.is_empty()).then(|| (timestamp, tail.to_vec()))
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
    fn reads_a_fetched_keyframe() {
        // Timestamp 256021333 us as a 4-byte varint, then the picture.
        let mut bytes = vec![0x8f, 0x42, 0x93, 0x55];
        bytes.extend(b"picture");
        let payload = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let line = format!(r#"{{"group":1,"frame":0,"size":11,"payload":"{payload}"}}"#);
        assert_eq!(keyframe(&line), Some((256_021_333, b"picture".to_vec())));
        assert_eq!(
            keyframe(&line.replace(r#""frame":0"#, r#""frame":3"#)),
            None
        );
        assert_eq!(keyframe(r#"{"frame":0,"payload":"jw=="}"#), None);
        assert_eq!(keyframe("not json"), None);
    }
}
