//! What the packager reads from a broadcast's hang catalog.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// The moq epoch, 2020-01-01T00:00:00Z, in Unix seconds.
const MOQ_EPOCH: u64 = 1_577_836_800;

/// How far a frame's capture time may be from now and still be believed. WHIP
/// from OBS 33 comes out decades off (services/ingest/README.md). The player
/// draws the same line (web/player/clock.ts).
const PLAUSIBLE: Duration = Duration::from_secs(60 * 60);

/// The wall-clock time of presentation time zero: `sync.clock`, or the root
/// `clock` of older publishers, as web/player/clock.ts reads it.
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

pub fn plausible(capture: SystemTime, now: SystemTime) -> bool {
    let off = capture
        .duration_since(now)
        .unwrap_or_else(|early| early.duration());
    off <= PLAUSIBLE
}

/// One video rendition to serve as an HLS variant.
#[derive(Clone, Debug, PartialEq)]
pub struct Rendition {
    /// Its path segment: `source`, or the rung's name, such as `360p`.
    pub name: String,
    pub broadcast: String,
    pub track: String,
    /// Whether this rendition's path also carries the stream's sound.
    pub audio: bool,
    height: u64,
}

/// Every video rendition of a stream: the source's own, then the rungs the
/// transcoder lists beside them in `<stream>/transcode.hang`, tallest first.
pub fn renditions(stream: &str, source: &Value, ladder: Option<&Value>) -> Vec<Rendition> {
    let mut found = videos(stream, source, |_| true);
    for (i, rendition) in found.iter_mut().enumerate() {
        if i == 0 {
            rendition.name = "source".to_owned();
            rendition.audio = source["audio"]["renditions"]
                .as_object()
                .is_some_and(|tracks| !tracks.is_empty());
        }
    }
    if let Some(ladder) = ladder {
        // An entry with a `broadcast` of its own refers back to the source.
        let broadcast = format!("{stream}/transcode.hang");
        let mut rungs = videos(&broadcast, ladder, |config| config["broadcast"].is_null());
        rungs.sort_by_key(|rung| std::cmp::Reverse(rung.height));
        found.extend(rungs);
    }
    found
}

fn videos(broadcast: &str, catalog: &Value, wanted: fn(&Value) -> bool) -> Vec<Rendition> {
    let Some(tracks) = catalog["video"]["renditions"].as_object() else {
        return Vec::new();
    };
    tracks
        .iter()
        .filter(|(_, config)| wanted(config))
        .map(|(track, config)| Rendition {
            name: path_segment(track.rsplit('/').next().unwrap_or(track)),
            broadcast: broadcast.to_owned(),
            track: track.clone(),
            audio: false,
            height: config["codedHeight"].as_u64().unwrap_or(0),
        })
        .collect()
}

fn path_segment(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "_-.".contains(c) {
                c
            } else {
                '-'
            }
        })
        .collect()
}

/// The declared bitrate of the sound, for the multivariant playlist.
pub fn audio_bitrate(source: &Value) -> u64 {
    source["audio"]["renditions"]
        .as_object()
        .and_then(|tracks| tracks.values().next()?["bitrate"].as_u64())
        .unwrap_or(0)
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
        let older = json!({"clock": {"wall": 218612727793536u64}});
        assert_eq!(clock(&current), Some(capture));
        assert_eq!(clock(&older), Some(capture));
        assert_eq!(clock(&json!({})), None);
        assert_eq!(clock(&json!({"clock": {"wall": 1, "timescale": 0}})), None);
    }

    #[test]
    fn believes_a_clock_within_an_hour() {
        let now = at("2026-12-05T00:00:00Z");
        assert!(plausible(at("2026-12-04T23:59:57Z"), now));
        assert!(plausible(at("2026-12-05T00:00:03Z"), now));
        assert!(!plausible(at("2020-01-01T00:00:00Z"), now));
    }

    // As the pinned moq CLI writes them.
    fn source() -> Value {
        json!({
            "video": {"renditions": {"0.avc3": {"codedHeight": 720}}},
            "audio": {"renditions": {"1.aac": {"bitrate": 129420}}},
        })
    }

    fn named(found: &[Rendition]) -> Vec<(&str, &str, &str, bool)> {
        found
            .iter()
            .map(|r| (&*r.name, &*r.broadcast, &*r.track, r.audio))
            .collect()
    }

    #[test]
    fn serves_the_source_and_every_rung() {
        let ladder = json!({"video": {"renditions": {
            "0.avc3": {"broadcast": ".", "codedHeight": 720},
            "video/360p": {"codedHeight": 360},
            "video/480p": {"codedHeight": 480},
        }}});
        assert_eq!(
            named(&renditions("a.hang", &source(), Some(&ladder))),
            [
                ("source", "a.hang", "0.avc3", true),
                ("480p", "a.hang/transcode.hang", "video/480p", false),
                ("360p", "a.hang/transcode.hang", "video/360p", false),
            ]
        );
        assert_eq!(audio_bitrate(&source()), 129420);
    }

    #[test]
    fn serves_the_source_alone_without_a_ladder() {
        assert_eq!(
            named(&renditions("a.hang", &source(), None)),
            [("source", "a.hang", "0.avc3", true)]
        );
        assert!(renditions("a.hang", &json!({}), None).is_empty());
    }
}
