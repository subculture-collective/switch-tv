//! The little of fragmented MP4 the packager needs from MediaMTX's output: each
//! file carries one track.

use std::ops::Range;

/// The boxes laid end to end in `range` of `data`: type and body range.
fn boxes(data: &[u8], range: Range<usize>) -> impl Iterator<Item = ([u8; 4], Range<usize>)> {
    let mut at = range.start;
    std::iter::from_fn(move || {
        let size = u32_at(data, at)? as usize;
        let kind = data.get(at + 4..at + 8)?.try_into().ok()?;
        if size < 8 || at + size > range.end {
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
    Some(u32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?))
}

fn u64_at(data: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(data.get(at..at + 8)?.try_into().ok()?))
}

/// The timescale of an initialization segment's track.
pub fn timescale(init: &[u8]) -> Option<u32> {
    let body = find(init, &[b"moov", b"trak", b"mdia", b"mdhd"])
        .into_iter()
        .next()?;
    let wide = *init.get(body.start)? == 1;
    u32_at(init, body.start + if wide { 20 } else { 12 }).filter(|&scale| scale > 0)
}

/// Where each `tfdt` body starts. MediaMTX writes version 1, with 64-bit times.
fn decode_times(media: &[u8]) -> Vec<usize> {
    find(media, &[b"moof", b"traf", b"tfdt"])
        .into_iter()
        .filter(|body| body.len() >= 12 && media[body.start] == 1)
        .map(|body| body.start + 4)
        .collect()
}

/// The decode time of the first sample, in the track's timescale.
pub fn start_time(media: &[u8]) -> Option<u64> {
    u64_at(media, *decode_times(media).first()?)
}

/// Moves every fragment's decode time by `delta` ticks of the track's timescale.
pub fn shift(media: &mut [u8], delta: i64) {
    for at in decode_times(media) {
        if let Some(time) = u64_at(media, at) {
            let moved = time.saturating_add_signed(delta);
            media[at..at + 8].copy_from_slice(&moved.to_be_bytes());
        }
    }
}

/// The presentation time of the first sample, in the track's timescale.
pub fn start_of_presentation(media: &[u8]) -> Option<i64> {
    presentation_time(media, |_| true)
}

/// The presentation time of the first sample containing `needle`, in the track's
/// timescale.
pub fn presentation_time_of(media: &[u8], needle: &[u8]) -> Option<i64> {
    presentation_time(media, |sample| contains(sample, needle))
}

/// Reads the first fragment only, which is all a part holds.
fn presentation_time(media: &[u8], wanted: impl Fn(&[u8]) -> bool) -> Option<i64> {
    let mut time = i64::try_from(start_time(media)?).ok()?;
    let run = find(media, &[b"moof", b"traf", b"trun"])
        .into_iter()
        .next()?;
    let samples = find(media, &[b"mdat"]).into_iter().next()?;
    let flags = u32_at(media, run.start)? & 0x00ff_ffff;
    let count = u32_at(media, run.start + 4)?;
    let mut at = run.start + 8;
    // Data offset and first sample's flags.
    at += 4 * (flags & 0x1 != 0) as usize + 4 * (flags & 0x4 != 0) as usize;
    let mut offset = samples.start;
    for _ in 0..count {
        let mut field = |present: u32| -> Option<u32> {
            if flags & present == 0 {
                return Some(0);
            }
            at += 4;
            u32_at(media, at - 4)
        };
        let duration = field(0x100)?;
        let size = field(0x200)? as usize;
        field(0x400)?;
        let composition = field(0x800)? as i32;
        let sample = media.get(offset..offset.checked_add(size)?)?;
        if wanted(sample) {
            return Some(time + i64::from(composition));
        }
        offset += size;
        time += i64::from(duration);
    }
    None
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty()
        && haystack
            .windows(needle.len())
            .any(|window| window == needle)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn atom(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = (body.len() as u32 + 8).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    /// A fragment as MediaMTX writes it: samples as (duration, composition offset, bytes).
    pub(crate) fn fragment(decode_time: u64, samples: &[(u32, i32, &[u8])]) -> Vec<u8> {
        let mut tfdt = vec![1, 0, 0, 0];
        tfdt.extend(decode_time.to_be_bytes());
        // Data offset, then duration, size, flags and composition offset per sample.
        let mut trun = 0x0100_0f01u32.to_be_bytes().to_vec();
        trun.extend((samples.len() as u32).to_be_bytes());
        trun.extend(0u32.to_be_bytes());
        let mut data = Vec::new();
        for (duration, composition, bytes) in samples {
            trun.extend(duration.to_be_bytes());
            trun.extend((bytes.len() as u32).to_be_bytes());
            trun.extend(0u32.to_be_bytes());
            trun.extend(composition.to_be_bytes());
            data.extend_from_slice(bytes);
        }
        let traf = [atom(b"tfdt", &tfdt), atom(b"trun", &trun)].concat();
        let moof = atom(b"moof", &atom(b"traf", &traf));
        [moof, atom(b"mdat", &data)].concat()
    }

    pub(crate) fn init(timescale: u32) -> Vec<u8> {
        let mut mdhd = vec![0; 12];
        mdhd.extend(timescale.to_be_bytes());
        mdhd.extend([0; 8]);
        atom(
            b"moov",
            &atom(b"trak", &atom(b"mdia", &atom(b"mdhd", &mdhd))),
        )
    }

    #[test]
    fn reads_the_timescale() {
        assert_eq!(timescale(&init(90_000)), Some(90_000));
        assert_eq!(timescale(b"junk"), None);
    }

    #[test]
    fn shifts_every_fragment() {
        let one = fragment(900_000, &[(3000, 0, b"a")]);
        let two = fragment(903_000, &[(3000, 0, b"b")]);
        let mut segment = [one, two.clone()].concat();
        shift(&mut segment, -900_000);
        assert_eq!(start_time(&segment), Some(0));
        assert_eq!(
            start_time(&segment[segment.len() - two.len()..]),
            Some(3000)
        );
    }

    #[test]
    fn finds_the_presentation_time_of_a_sample() {
        let media = fragment(
            900_000,
            &[(3000, 6000, b"first sample"), (3000, -3000, b"second one")],
        );
        assert_eq!(presentation_time_of(&media, b"sample"), Some(906_000));
        assert_eq!(presentation_time_of(&media, b"one"), Some(900_000));
        assert_eq!(presentation_time_of(&media, b"third"), None);
        assert_eq!(start_of_presentation(&media), Some(906_000));
        // Not across two samples.
        assert_eq!(presentation_time_of(&media, b"samplesecond"), None);
    }

    #[test]
    fn survives_truncated_input() {
        let media = fragment(1, &[(1, 0, b"abc")]);
        for end in 0..media.len() {
            presentation_time_of(&media[..end], b"abc");
            timescale(&media[..end]);
        }
    }
}
