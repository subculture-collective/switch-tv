//! Reading and rewriting MediaMTX's playlists, and writing our own multivariant
//! playlist over several of its paths.

use std::fmt::Write;
use std::time::{Duration, SystemTime};

const DATE: &str = "#EXT-X-PROGRAM-DATE-TIME:";

/// The value of one attribute in a tag's attribute list, without its quotes.
fn attribute<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    let mut rest = line.split_once(':')?.1;
    while !rest.is_empty() {
        let (key, value) = rest.split_once('=')?;
        let (value, after) = match value.strip_prefix('"') {
            Some(quoted) => {
                let (value, after) = quoted.split_once('"')?;
                (value, after.strip_prefix(',').unwrap_or(after))
            }
            None => value.split_once(',').unwrap_or((value, "")),
        };
        if key == name {
            return Some(value);
        }
        rest = after;
    }
    None
}

/// The media file a line of a media playlist lists: a part or a whole segment.
fn media_uri(line: &str) -> Option<&str> {
    if line.starts_with("#EXT-X-PART:") {
        attribute(line, "URI")
    } else {
        Some(line).filter(|line| !line.is_empty() && !line.starts_with('#'))
    }
}

/// The initialization segment of a media playlist.
pub fn map_uri(playlist: &str) -> Option<&str> {
    let line = playlist.lines().find(|l| l.starts_with("#EXT-X-MAP:"))?;
    attribute(line, "URI")
}

/// For each `EXT-X-PROGRAM-DATE-TIME`, the file whose start it dates.
pub fn dated(playlist: &str) -> Vec<&str> {
    let mut lines = playlist.lines();
    let mut found = Vec::new();
    while lines.any(|line| line.starts_with(DATE)) {
        found.extend(lines.clone().find_map(media_uri));
    }
    found
}

/// The playlist with each `EXT-X-PROGRAM-DATE-TIME` replaced by `date` of the
/// file it dates. A date `date` does not know is left as it was.
pub fn redate(playlist: &str, date: impl Fn(&str) -> Option<SystemTime>) -> String {
    let lines: Vec<&str> = playlist.lines().collect();
    let mut out = String::with_capacity(playlist.len());
    for (i, line) in lines.iter().enumerate() {
        let replaced = line
            .starts_with(DATE)
            .then(|| lines[i + 1..].iter().find_map(|l| media_uri(l)))
            .flatten()
            .and_then(&date);
        match replaced {
            Some(at) => {
                let _ = writeln!(out, "{DATE}{}", humantime::format_rfc3339_millis(at));
            }
            None => {
                let _ = writeln!(out, "{line}");
            }
        }
    }
    out
}

/// The parts that can be decoded on their own, each with the time the playlist's
/// own dates give its start. MediaMTX must run in UTC.
pub fn independent_parts(playlist: &str) -> Vec<(&str, Option<SystemTime>)> {
    let mut found = Vec::new();
    // Where the next part starts.
    let mut at = None;
    let mut segment = None;
    for line in playlist.lines() {
        if let Some(date) = line.strip_prefix(DATE) {
            at = humantime::parse_rfc3339(date).ok();
            segment = at;
        } else if line.starts_with("#EXT-X-PART:") {
            if attribute(line, "INDEPENDENT") == Some("YES") {
                found.extend(attribute(line, "URI").map(|uri| (uri, at)));
            }
            at = at.zip(seconds(attribute(line, "DURATION"))).map(sum);
        } else if let Some(length) = line.strip_prefix("#EXTINF:") {
            segment = segment.zip(seconds(length.split(',').next())).map(sum);
            at = segment;
        }
    }
    found
}

fn seconds(text: Option<&str>) -> Option<Duration> {
    Duration::try_from_secs_f64(text?.parse().ok()?).ok()
}

fn sum((time, length): (SystemTime, Duration)) -> SystemTime {
    time + length
}

/// What MediaMTX's multivariant playlist says about one path.
pub struct Index {
    pub video_uri: String,
    /// The audio rendition's playlist, if the path carries sound.
    pub audio_uri: Option<String>,
    pub bandwidth: u64,
    pub average_bandwidth: u64,
    pub video_codec: String,
    pub audio_codec: Option<String>,
    pub resolution: String,
    pub frame_rate: Option<String>,
}

pub fn parse_index(playlist: &str) -> Option<Index> {
    let mut lines = playlist.lines();
    let audio_uri = playlist
        .lines()
        .find(|l| l.starts_with("#EXT-X-MEDIA:") && attribute(l, "TYPE") == Some("AUDIO"))
        .and_then(|l| attribute(l, "URI"));
    let variant = lines.find(|l| l.starts_with("#EXT-X-STREAM-INF:"))?;
    let video_uri = lines.find(|l| !l.is_empty() && !l.starts_with('#'))?;
    let mut codecs = attribute(variant, "CODECS")?.split(',');
    let number = |name| attribute(variant, name)?.parse::<u64>().ok();
    Some(Index {
        video_uri: video_uri.to_owned(),
        audio_uri: audio_uri.map(str::to_owned),
        bandwidth: number("BANDWIDTH")?,
        average_bandwidth: number("AVERAGE-BANDWIDTH")?,
        video_codec: codecs.next()?.to_owned(),
        audio_codec: codecs.next().map(str::to_owned),
        resolution: attribute(variant, "RESOLUTION")?.to_owned(),
        frame_rate: attribute(variant, "FRAME-RATE").map(str::to_owned),
    })
}

/// The stream's multivariant playlist: every rendition's video, in the order
/// given, all sharing the sound of the first rendition that carries any.
/// `audio_bitrate` is added to each variant, since MediaMTX counts only video.
pub fn multivariant(renditions: &[(String, Index)], audio_bitrate: u64) -> String {
    let mut out = String::from("#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-INDEPENDENT-SEGMENTS\n");
    let audio = renditions.iter().find_map(|(name, index)| {
        Some((name, index.audio_uri.as_ref()?, index.audio_codec.as_ref()?))
    });
    if let Some((name, uri, _)) = audio {
        let _ = writeln!(
            out,
            "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"audio\",DEFAULT=YES,AUTOSELECT=YES,URI=\"{name}/{uri}\""
        );
    }
    for (name, index) in renditions {
        let extra = audio.map_or(0, |_| audio_bitrate);
        let _ = write!(
            out,
            "#EXT-X-STREAM-INF:BANDWIDTH={},AVERAGE-BANDWIDTH={},CODECS=\"{}",
            index.bandwidth + extra,
            index.average_bandwidth + extra,
            index.video_codec,
        );
        if let Some((_, _, codec)) = audio {
            let _ = write!(out, ",{codec}");
        }
        let _ = write!(out, "\",RESOLUTION={}", index.resolution);
        if let Some(rate) = &index.frame_rate {
            let _ = write!(out, ",FRAME-RATE={rate}");
        }
        if audio.is_some() {
            out.push_str(",AUDIO=\"audio\"");
        }
        let _ = writeln!(out, "\n{name}/{}", index.video_uri);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    // As MediaMTX 1.22.1 writes them.
    const SOURCE: &str = r#"#EXTM3U
#EXT-X-VERSION:10
#EXT-X-INDEPENDENT-SEGMENTS

#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio2",AUTOSELECT=YES,DEFAULT=YES,URI="audio2_stream.m3u8"

#EXT-X-STREAM-INF:BANDWIDTH=3204448,AVERAGE-BANDWIDTH=3024380,CODECS="avc1.42c01f,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=30.000,AUDIO="audio"
video1_stream.m3u8
"#;
    const RUNG: &str = r#"#EXTM3U
#EXT-X-VERSION:10
#EXT-X-INDEPENDENT-SEGMENTS

#EXT-X-STREAM-INF:BANDWIDTH=800000,AVERAGE-BANDWIDTH=700000,CODECS="avc1.4d0028",RESOLUTION=640x360,FRAME-RATE=30.000
video1_stream.m3u8
"#;
    const MEDIA: &str = r#"#EXTM3U
#EXT-X-VERSION:10
#EXT-X-TARGETDURATION:1
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=0.83500,CAN-SKIP-UNTIL=6.00000
#EXT-X-PART-INF:PART-TARGET=0.33400
#EXT-X-MEDIA-SEQUENCE:8
#EXT-X-MAP:URI="ab_video1_init.mp4"
#EXTINF:1.00000,
ab_video1_seg8.mp4
#EXT-X-PROGRAM-DATE-TIME:2026-12-04T23:46:03.726Z
#EXT-X-PART:DURATION=0.50000,URI="ab_video1_part18.mp4",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.50000,URI="ab_video1_part19.mp4"
#EXTINF:1.00000,
ab_video1_seg9.mp4
#EXT-X-PART:DURATION=0.50000,URI="ab_video1_part20.mp4",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.50000,URI="ab_video1_part21.mp4",INDEPENDENT=YES
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="ab_video1_part22.mp4"
"#;

    fn at(text: &str) -> SystemTime {
        humantime::parse_rfc3339(text).unwrap()
    }

    #[test]
    fn dates_name_the_file_they_precede() {
        assert_eq!(map_uri(MEDIA), Some("ab_video1_init.mp4"));
        assert_eq!(dated(MEDIA), ["ab_video1_part18.mp4"]);
        // A segment without parts, as audio-less older playlists list it.
        let plain = "#EXT-X-PROGRAM-DATE-TIME:2026-12-04T00:00:00Z\n#EXTINF:1,\nseg1.mp4\n";
        assert_eq!(dated(plain), ["seg1.mp4"]);
    }

    #[test]
    fn redates_only_what_it_knows() {
        let capture = at("2026-12-04T23:46:03.401Z");
        let known = redate(MEDIA, |uri| {
            (uri == "ab_video1_part18.mp4").then_some(capture)
        });
        assert_eq!(
            known,
            MEDIA.replace("23:46:03.726Z", "23:46:03.401Z"),
            "nothing else changes"
        );
        assert_eq!(redate(MEDIA, |_| None), MEDIA);
    }

    #[test]
    fn times_independent_parts_from_the_dates() {
        assert_eq!(
            independent_parts(MEDIA),
            [
                ("ab_video1_part18.mp4", Some(at("2026-12-04T23:46:03.726Z"))),
                ("ab_video1_part20.mp4", Some(at("2026-12-04T23:46:04.726Z"))),
                ("ab_video1_part21.mp4", Some(at("2026-12-04T23:46:05.226Z"))),
            ]
        );
    }

    #[test]
    fn lists_every_rendition_with_the_source_sound() {
        let renditions = [
            ("source".to_owned(), parse_index(SOURCE).unwrap()),
            ("360p".to_owned(), parse_index(RUNG).unwrap()),
        ];
        assert_eq!(
            multivariant(&renditions, 128_000),
            r#"#EXTM3U
#EXT-X-VERSION:10
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio",DEFAULT=YES,AUTOSELECT=YES,URI="source/audio2_stream.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3332448,AVERAGE-BANDWIDTH=3152380,CODECS="avc1.42c01f,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=30.000,AUDIO="audio"
source/video1_stream.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=928000,AVERAGE-BANDWIDTH=828000,CODECS="avc1.4d0028,mp4a.40.2",RESOLUTION=640x360,FRAME-RATE=30.000,AUDIO="audio"
360p/video1_stream.m3u8
"#
        );
    }

    #[test]
    fn lists_video_alone_when_there_is_no_sound() {
        let playlist = multivariant(&[("360p".to_owned(), parse_index(RUNG).unwrap())], 128_000);
        assert!(!playlist.contains("AUDIO"), "{playlist}");
        assert!(playlist.contains("BANDWIDTH=800000,"), "{playlist}");
    }
}
