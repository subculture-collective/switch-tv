//! Reads the fragmented MP4 that `moq export fmp4` writes for one track: an
//! initialization segment, then one `moof` and `mdat` per fragment.

use std::ops::Range;

use tokio::io::{AsyncRead, AsyncReadExt};

/// What a fragment's header says about its samples.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Timing {
    /// Decode time of the first sample, in the track's timescale.
    pub start: u64,
    pub duration: u64,
    /// Whether the first sample is a sync sample, where a segment may begin.
    pub sync: bool,
}

/// Defaults a fragment falls back on, from the initialization segment's `trex`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Track {
    pub timescale: u32,
    duration: u32,
    flags: u32,
}

/// Bit 16 of the sample flags: `sample_is_non_sync_sample`.
const NON_SYNC: u32 = 0x1_0000;

/// One top-level box at a time, whole, with its type.
pub async fn next_box(
    input: &mut (impl AsyncRead + Unpin),
) -> std::io::Result<Option<([u8; 4], Vec<u8>)>> {
    let mut header = [0; 8];
    match input.read_exact(&mut header).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let kind: [u8; 4] = header[4..].try_into().expect("four bytes");
    let mut size = u64::from(u32::from_be_bytes(
        header[..4].try_into().expect("four bytes"),
    ));
    let mut data = header.to_vec();
    if size == 1 {
        let mut large = [0; 8];
        input.read_exact(&mut large).await?;
        size = u64::from_be_bytes(large);
        data.extend(large);
    }
    let rest = size
        .checked_sub(data.len() as u64)
        .filter(|_| size != 0)
        .ok_or_else(|| std::io::Error::other(format!("bad box size {size}")))?;
    let start = data.len();
    data.resize(
        start + usize::try_from(rest).map_err(std::io::Error::other)?,
        0,
    );
    input.read_exact(&mut data[start..]).await?;
    Ok(Some((kind, data)))
}

/// The track an initialization segment describes.
pub fn track(init: &[u8]) -> Option<Track> {
    let mdhd = find(init, &[b"moov", b"trak", b"mdia", b"mdhd"])
        .into_iter()
        .next()?;
    let wide = *init.get(mdhd.start)? == 1;
    let timescale = u32_at(init, mdhd.start + if wide { 20 } else { 12 }).filter(|&s| s > 0)?;
    // version and flags, track_ID, sample_description_index, then the defaults.
    let trex = find(init, &[b"moov", b"mvex", b"trex"]).into_iter().next();
    let default = |offset| {
        trex.as_ref()
            .and_then(|body| u32_at(init, body.start + offset))
            .unwrap_or(0)
    };
    Some(Track {
        timescale,
        duration: default(12),
        flags: default(20),
    })
}

/// A `moof` box's timing; it describes one track.
pub fn timing(moof: &[u8], track: Track) -> Option<Timing> {
    let traf = find(moof, &[b"moof", b"traf"]).into_iter().next()?;
    let in_traf = |kind: &[u8; 4]| {
        boxes(moof, traf.clone())
            .find(|(k, _)| k == kind)
            .map(|(_, body)| body)
    };
    let tfdt = in_traf(b"tfdt")?;
    let start = match moof.get(tfdt.start)? {
        1 => u64_at(moof, tfdt.start + 4)?,
        _ => u64::from(u32_at(moof, tfdt.start + 4)?),
    };
    let mut duration_default = track.duration;
    let mut flags_default = track.flags;
    if let Some(tfhd) = in_traf(b"tfhd") {
        let flags = u32_at(moof, tfhd.start)? & 0x00ff_ffff;
        // After version and flags, and track_ID.
        let mut at = tfhd.start + 8;
        at += 8 * usize::from(flags & 0x1 != 0) + 4 * usize::from(flags & 0x2 != 0);
        if flags & 0x8 != 0 {
            duration_default = u32_at(moof, at)?;
            at += 4;
        }
        at += 4 * usize::from(flags & 0x10 != 0);
        if flags & 0x20 != 0 {
            flags_default = u32_at(moof, at)?;
        }
    }
    let mut duration = 0u64;
    let mut first_flags = None;
    for (kind, run) in boxes(moof, traf) {
        if &kind != b"trun" {
            continue;
        }
        let flags = u32_at(moof, run.start)? & 0x00ff_ffff;
        let count = u32_at(moof, run.start + 4)?;
        let mut at = run.start + 8 + 4 * usize::from(flags & 0x1 != 0);
        let first = (flags & 0x4 != 0).then(|| u32_at(moof, at));
        at += 4 * usize::from(flags & 0x4 != 0);
        for i in 0..count {
            let mut field = |present: u32| -> Option<Option<u32>> {
                if flags & present == 0 {
                    return Some(None);
                }
                at += 4;
                u32_at(moof, at - 4).map(Some)
            };
            let sample_duration = field(0x100)?.unwrap_or(duration_default);
            field(0x200)?;
            let sample_flags = field(0x400)?.unwrap_or(flags_default);
            field(0x800)?;
            duration += u64::from(sample_duration);
            if i == 0 && first_flags.is_none() {
                first_flags = Some(match first {
                    Some(flags) => flags?,
                    None => sample_flags,
                });
            }
        }
    }
    Some(Timing {
        start,
        duration,
        sync: first_flags? & NON_SYNC == 0,
    })
}

/// The boxes laid end to end in `range` of `data`: type and body range.
fn boxes(data: &[u8], range: Range<usize>) -> impl Iterator<Item = ([u8; 4], Range<usize>)> {
    let mut at = range.start;
    std::iter::from_fn(move || {
        let size = u32_at(data, at)? as usize;
        let kind = data.get(at + 4..at + 8)?.try_into().ok()?;
        if size < 8 || at.checked_add(size)? > range.end {
            return None;
        }
        let body = at + 8..at + size;
        at += size;
        Some((kind, body))
    })
}

/// The bodies of every box at `path`, outermost first.
fn find(data: &[u8], path: &[&[u8; 4]]) -> Vec<Range<usize>> {
    let whole = 0..data.len();
    let mut found = vec![whole];
    for want in path {
        found = found
            .into_iter()
            .flat_map(|range| boxes(data, range))
            .filter(|(kind, _)| kind == *want)
            .map(|(_, body)| body)
            .collect();
    }
    found
}

fn u32_at(data: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        data.get(at..at.checked_add(4)?)?.try_into().ok()?,
    ))
}

fn u64_at(data: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(
        data.get(at..at.checked_add(8)?)?.try_into().ok()?,
    ))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn atom(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = (body.len() as u32 + 8).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    pub(crate) fn init(timescale: u32, default_duration: u32) -> Vec<u8> {
        let mut mdhd = vec![0; 12];
        mdhd.extend(timescale.to_be_bytes());
        mdhd.extend([0; 8]);
        let mut trex = vec![0; 4];
        trex.extend(1u32.to_be_bytes());
        trex.extend(1u32.to_be_bytes());
        trex.extend(default_duration.to_be_bytes());
        trex.extend(0u32.to_be_bytes());
        trex.extend(NON_SYNC.to_be_bytes());
        let trak = atom(b"trak", &atom(b"mdia", &atom(b"mdhd", &mdhd)));
        let mvex = atom(b"mvex", &atom(b"trex", &trex));
        [
            atom(b"ftyp", b"iso6"),
            atom(b"moov", &[trak, mvex].concat()),
        ]
        .concat()
    }

    /// A fragment with per-sample durations and the first sample's flags.
    pub(crate) fn fragment(decode_time: u64, durations: &[u32], sync: bool) -> Vec<u8> {
        let mut tfhd = vec![0, 0, 0, 0];
        tfhd.extend(1u32.to_be_bytes());
        let mut tfdt = vec![1, 0, 0, 0];
        tfdt.extend(decode_time.to_be_bytes());
        let mut trun = 0x0000_0305u32.to_be_bytes().to_vec();
        trun.extend((durations.len() as u32).to_be_bytes());
        trun.extend(0u32.to_be_bytes());
        trun.extend((if sync { 0x0200_0000 } else { NON_SYNC }).to_be_bytes());
        for duration in durations {
            trun.extend(duration.to_be_bytes());
            trun.extend(1u32.to_be_bytes());
        }
        let traf = [
            atom(b"tfhd", &tfhd),
            atom(b"tfdt", &tfdt),
            atom(b"trun", &trun),
        ]
        .concat();
        let moof = atom(b"moof", &atom(b"traf", &traf));
        [moof, atom(b"mdat", &vec![0; durations.len()])].concat()
    }

    #[test]
    fn reads_the_track() {
        let track = track(&init(90_000, 3000)).unwrap();
        assert_eq!(track.timescale, 90_000);
        assert_eq!(track.duration, 3000);
        assert!(super::track(b"junk").is_none());
    }

    #[test]
    fn reads_a_fragment() {
        let track = track(&init(1_000_000, 0)).unwrap();
        let media = fragment(5_000_000, &[33_333, 33_334], true);
        let moof = &media[..media.len() - 10];
        assert_eq!(
            timing(moof, track),
            Some(Timing {
                start: 5_000_000,
                duration: 66_667,
                sync: true
            })
        );
        let other = fragment(1, &[10], false);
        assert!(!timing(&other[..other.len() - 9], track).unwrap().sync);
    }

    #[test]
    fn falls_back_on_the_track_defaults() {
        // No per-sample durations nor first-sample flags: trex's apply.
        let track = track(&init(48_000, 1024)).unwrap();
        let mut tfdt = vec![0, 0, 0, 0];
        tfdt.extend(7u32.to_be_bytes());
        let mut trun = 0u32.to_be_bytes().to_vec();
        trun.extend(3u32.to_be_bytes());
        let traf = [atom(b"tfdt", &tfdt), atom(b"trun", &trun)].concat();
        let moof = atom(b"moof", &atom(b"traf", &traf));
        assert_eq!(
            timing(&moof, track),
            Some(Timing {
                start: 7,
                duration: 3072,
                sync: false
            })
        );
    }

    #[tokio::test]
    async fn reads_boxes_one_at_a_time() {
        let stream = [init(1000, 0), fragment(0, &[1], true)].concat();
        let mut input = &stream[..];
        let mut kinds = Vec::new();
        while let Some((kind, _)) = next_box(&mut input).await.unwrap() {
            kinds.push(kind);
        }
        assert_eq!(kinds, [*b"ftyp", *b"moov", *b"moof", *b"mdat"]);
        let mut cut = &stream[..stream.len() - 1];
        while let Ok(Some(_)) = next_box(&mut cut).await {}
    }

    #[test]
    fn survives_truncated_input() {
        let track = track(&init(1000, 0)).unwrap();
        let media = fragment(1, &[1, 2], true);
        for end in 0..media.len() {
            timing(&media[..end], track);
            super::track(&init(1000, 0)[..end.min(40)]);
        }
    }
}
