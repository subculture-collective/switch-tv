//! What the recorder reads from a stream's hang catalogs.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// The moq epoch, 2020-01-01T00:00:00Z, in Unix seconds.
const MOQ_EPOCH: u64 = 1_577_836_800;

/// How far a capture time may be from now and still be believed, as the packager
/// and web/player/clock.ts draw the line.
const PLAUSIBLE: Duration = Duration::from_secs(60 * 60);

/// The wall-clock time of presentation time zero: `sync.clock`, or the root
/// `clock` of older publishers. The same reading as services/packager.
pub fn clock(catalog: &Value) -> Option<SystemTime> {
    [&catalog["sync"]["clock"], &catalog["clock"]]
        .into_iter()
        .find_map(|clock| {
            let wall = clock["wall"].as_u64()?;
            let timescale = match &clock["timescale"] {
                Value::Null => 1_000_000,
                scale => scale.as_u64().filter(|&scale| scale > 0)?,
            };
            let micros = u128::from(wall) * 1_000_000 / u128::from(timescale);
            let since = Duration::from_micros(micros.try_into().ok()?);
            UNIX_EPOCH
                .checked_add(Duration::from_secs(MOQ_EPOCH))?
                .checked_add(since)
        })
}

/// Whether a capture time is near enough to now to be believed. WHIP from OBS 33
/// comes out decades off (services/ingest/README.md).
pub fn plausible(capture: SystemTime, now: SystemTime) -> bool {
    let off = capture
        .duration_since(now)
        .unwrap_or_else(|early| early.duration());
    off <= PLAUSIBLE
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Video,
    Audio,
}

/// One track to record.
#[derive(Clone, Debug, PartialEq)]
pub struct Rendition {
    /// Its folder in the recording: `source`, `audio`, or the rung's name.
    pub name: String,
    pub broadcast: String,
    pub track: String,
    pub kind: Kind,
}

/// Every track of a stream worth keeping: the source's video and audio, then the
/// rungs the transcoder lists in `<stream>/transcode.hang`. Entries the ladder
/// refers back to the source with (a `broadcast` of their own) are the source's.
pub fn renditions(stream: &str, source: &Value, ladder: Option<&Value>) -> Vec<Rendition> {
    let mut found = Vec::new();
    for (kind, section, first) in [
        (Kind::Video, "video", "source"),
        (Kind::Audio, "audio", "audio"),
    ] {
        for (i, track) in tracks(source, section, |_| true).into_iter().enumerate() {
            let name = match i {
                0 => first.to_owned(),
                _ => format!("{first}-{}", folder(&track)),
            };
            found.push(Rendition {
                name,
                broadcast: stream.to_owned(),
                track,
                kind,
            });
        }
    }
    if let Some(ladder) = ladder {
        let broadcast = format!("{stream}/transcode.hang");
        for track in tracks(ladder, "video", |config| config["broadcast"].is_null()) {
            found.push(Rendition {
                name: folder(track.rsplit('/').next().unwrap_or(&track)),
                broadcast: broadcast.clone(),
                track,
                kind: Kind::Video,
            });
        }
    }
    found
}

fn tracks(catalog: &Value, section: &str, wanted: fn(&Value) -> bool) -> Vec<String> {
    catalog[section]["renditions"]
        .as_object()
        .map(|tracks| {
            tracks
                .iter()
                .filter(|(_, config)| wanted(config))
                .map(|(track, _)| track.clone())
                .collect()
        })
        .unwrap_or_default()
}

fn folder(name: &str) -> String {
    name.chars()
        .map(|c| match c.is_ascii_alphanumeric() || "_-.".contains(c) {
            true => c,
            false => '-',
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(text: &str) -> SystemTime {
        humantime::parse_rfc3339(text).unwrap()
    }

    #[test]
    fn reads_the_clock_where_either_publisher_writes_it() {
        let capture = at("2026-12-05T05:45:27.793536Z");
        let current =
            json!({"sync": {"clock": {"wall": 218612727793536u64, "timescale": 1000000}}});
        assert_eq!(clock(&current), Some(capture));
        assert_eq!(
            clock(&json!({"clock": {"wall": 218612727793536u64}})),
            Some(capture)
        );
        assert_eq!(clock(&json!({})), None);
    }

    #[test]
    fn believes_a_capture_time_within_an_hour() {
        let now = at("2026-12-05T00:00:00Z");
        assert!(plausible(at("2026-12-04T23:59:57Z"), now));
        assert!(plausible(at("2026-12-05T00:00:03Z"), now));
        assert!(!plausible(at("2020-01-01T00:00:00Z"), now));
    }

    #[test]
    fn records_the_source_its_sound_and_every_rung() {
        // As the pinned moq CLI and transcode.sh write them.
        let source = json!({
            "video": {"renditions": {"0.avc3": {"codedHeight": 720}}},
            "audio": {"renditions": {"1.aac": {}}},
        });
        let ladder = json!({
            "video": {"renditions": {
                "0.avc3": {"broadcast": "."},
                "video/360p": {},
                "video/480p": {},
            }},
            "audio": {"renditions": {"1.aac": {"broadcast": "."}}},
        });
        let found: Vec<_> = renditions("a.hang", &source, Some(&ladder))
            .into_iter()
            .map(|r| (r.name, r.broadcast, r.track, r.kind))
            .collect();
        let row = |name: &str, broadcast: &str, track: &str, kind| {
            (
                name.to_owned(),
                broadcast.to_owned(),
                track.to_owned(),
                kind,
            )
        };
        assert_eq!(
            found,
            [
                row("source", "a.hang", "0.avc3", Kind::Video),
                row("audio", "a.hang", "1.aac", Kind::Audio),
                row("360p", "a.hang/transcode.hang", "video/360p", Kind::Video),
                row("480p", "a.hang/transcode.hang", "video/480p", Kind::Video),
            ]
        );
        assert_eq!(renditions("a.hang", &source, None).len(), 2);
    }
}
