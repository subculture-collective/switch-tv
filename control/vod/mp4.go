package vod

import (
	"encoding/binary"
	"fmt"
)

// track is what a multivariant playlist says about a rendition, read from its
// initialization segment.
type track struct {
	// codec is the RFC 6381 codec string, or "" if it is not one this reads.
	codec         string
	width, height int
}

// readInit finds the first sample entry of an initialization segment
// (moov/trak/mdia/minf/stbl/stsd) and reads its codec and picture size.
func readInit(data []byte) track {
	stsd := descend(data, "moov", "trak", "mdia", "minf", "stbl", "stsd")
	// A full box: version and flags, then the entry count.
	if len(stsd) < 8 {
		return track{}
	}
	kind, entry, ok := nextBox(stsd[8:])
	if !ok {
		return track{}
	}
	switch kind {
	case "avc1", "avc3":
		// SampleEntry (8 bytes), then VisualSampleEntry: 16 bytes before the
		// width and height, and 50 after them, then the child boxes.
		if len(entry) < 78 {
			return track{}
		}
		t := track{
			width:  int(binary.BigEndian.Uint16(entry[24:])),
			height: int(binary.BigEndian.Uint16(entry[26:])),
		}
		if avcC := child(entry[78:], "avcC"); len(avcC) >= 4 {
			t.codec = fmt.Sprintf("%s.%02x%02x%02x", kind, avcC[1], avcC[2], avcC[3])
		}
		return t
	case "mp4a":
		// SampleEntry, then AudioSampleEntry: 20 bytes before the child boxes.
		if len(entry) < 28 {
			return track{}
		}
		if aot := audioObjectType(child(entry[28:], "esds")); aot > 0 {
			return track{codec: fmt.Sprintf("mp4a.40.%d", aot)}
		}
		return track{}
	case "Opus":
		return track{codec: "opus"}
	}
	return track{}
}

// audioObjectType reads the AAC audio object type from an esds box's
// descriptors (ISO/IEC 14496-1): ES_Descriptor, DecoderConfigDescriptor,
// DecoderSpecificInfo. 0 if it cannot.
func audioObjectType(esds []byte) int {
	if len(esds) < 4 {
		return 0
	}
	data := esds[4:] // version and flags
	tag, body, ok := descriptor(data)
	if !ok || tag != 3 || len(body) < 3 {
		return 0
	}
	flags := body[2]
	body = body[3:]
	if flags&0x80 != 0 { // dependsOn_ES_ID
		body = body[min(2, len(body)):]
	}
	if flags&0x40 != 0 && len(body) > 0 { // URL
		body = body[min(1+int(body[0]), len(body)):]
	}
	if flags&0x20 != 0 { // OCR_ES_Id
		body = body[min(2, len(body)):]
	}
	tag, body, ok = descriptor(body)
	if !ok || tag != 4 || len(body) < 13 || body[0] != 0x40 {
		return 0
	}
	tag, body, ok = descriptor(body[13:])
	if !ok || tag != 5 || len(body) < 1 {
		return 0
	}
	return int(body[0] >> 3)
}

// descriptor reads one descriptor's tag and body, whose size is coded in up to
// four bytes of seven bits.
func descriptor(data []byte) (byte, []byte, bool) {
	if len(data) < 2 {
		return 0, nil, false
	}
	tag := data[0]
	size, i := 0, 1
	for ; i < len(data) && i <= 4; i++ {
		size = size<<7 | int(data[i]&0x7f)
		if data[i]&0x80 == 0 {
			i++
			break
		}
	}
	if i+size > len(data) {
		return 0, nil, false
	}
	return tag, data[i : i+size], true
}

// descend returns the body of the box at the path, or nil.
func descend(data []byte, path ...string) []byte {
	for _, kind := range path {
		data = child(data, kind)
		if data == nil {
			return nil
		}
	}
	return data
}

// child returns the body of the first box of this kind, or nil.
func child(data []byte, kind string) []byte {
	for len(data) > 0 {
		k, body, ok := nextBox(data)
		if !ok {
			return nil
		}
		if k == kind {
			return body
		}
		data = data[8+len(body):]
	}
	return nil
}

// nextBox reads the box at the start of data. Boxes with 64-bit sizes or that
// run to the end of the file are not used in initialization segments.
func nextBox(data []byte) (string, []byte, bool) {
	if len(data) < 8 {
		return "", nil, false
	}
	size := int(binary.BigEndian.Uint32(data))
	if size < 8 || size > len(data) {
		return "", nil, false
	}
	return string(data[4:8]), data[8:size], true
}

// defaults are the sample duration and flags a fragment falls back on, from
// the initialization segment's moov/mvex/trex.
type defaults struct {
	duration, flags uint32
}

func readDefaults(init []byte) defaults {
	trex := descend(init, "moov", "mvex", "trex")
	// Version and flags, track_ID, sample_description_index, then the defaults.
	if len(trex) < 24 {
		return defaults{}
	}
	return defaults{binary.BigEndian.Uint32(trex[12:]), binary.BigEndian.Uint32(trex[20:])}
}

// fragment is one moof and its mdat in a media segment.
type fragment struct {
	// offset and size are the pair's bytes in the segment.
	offset, size int64
	// start is the decode time of the first sample and duration the samples'
	// total, in the track's timescale.
	start, duration int64
	// sync is whether the first sample is a sync sample, where playback may start.
	sync bool
}

// sampleNonSync is bit 16 of the sample flags, sample_is_non_sync_sample.
const sampleNonSync = 0x1_0000

// readFragments splits a media segment, as the recorder writes it (one moof
// and one mdat per fragment), into its fragments. ok is false for anything
// else.
func readFragments(data []byte, d defaults) ([]fragment, bool) {
	var found []fragment
	at := 0
	for at < len(data) {
		kind, moof, ok := nextBox(data[at:])
		if !ok || kind != "moof" {
			return nil, false
		}
		mdatAt := at + 8 + len(moof)
		kind, mdat, ok := nextBox(data[mdatAt:])
		if !ok || kind != "mdat" {
			return nil, false
		}
		f, ok := readMoof(moof, d)
		if !ok {
			return nil, false
		}
		end := mdatAt + 8 + len(mdat)
		f.offset, f.size = int64(at), int64(end-at)
		found = append(found, f)
		at = end
	}
	return found, len(found) > 0
}

// readMoof reads a moof's first traf: tfdt, tfhd's defaults and the truns.
func readMoof(moof []byte, d defaults) (fragment, bool) {
	traf := child(moof, "traf")
	tfdt := child(traf, "tfdt")
	if len(tfdt) < 8 {
		return fragment{}, false
	}
	var f fragment
	if tfdt[0] == 1 {
		if len(tfdt) < 12 {
			return fragment{}, false
		}
		f.start = int64(binary.BigEndian.Uint64(tfdt[4:]))
	} else {
		f.start = int64(binary.BigEndian.Uint32(tfdt[4:]))
	}
	if tfhd := child(traf, "tfhd"); len(tfhd) >= 8 {
		flags := binary.BigEndian.Uint32(tfhd) & 0xffffff
		at := 8
		if flags&0x1 != 0 { // base_data_offset
			at += 8
		}
		if flags&0x2 != 0 { // sample_description_index
			at += 4
		}
		if flags&0x8 != 0 && len(tfhd) >= at+4 {
			d.duration = binary.BigEndian.Uint32(tfhd[at:])
			at += 4
		}
		if flags&0x10 != 0 { // default_sample_size
			at += 4
		}
		if flags&0x20 != 0 && len(tfhd) >= at+4 {
			d.flags = binary.BigEndian.Uint32(tfhd[at:])
		}
	}
	first := true
	for rest := traf; len(rest) > 0; {
		kind, run, ok := nextBox(rest)
		if !ok {
			return fragment{}, false
		}
		rest = rest[8+len(run):]
		if kind != "trun" {
			continue
		}
		if len(run) < 8 {
			return fragment{}, false
		}
		flags := binary.BigEndian.Uint32(run) & 0xffffff
		count := int(binary.BigEndian.Uint32(run[4:]))
		at := 8
		if flags&0x1 != 0 { // data_offset
			at += 4
		}
		var firstFlags *uint32
		if flags&0x4 != 0 {
			if len(run) < at+4 {
				return fragment{}, false
			}
			v := binary.BigEndian.Uint32(run[at:])
			firstFlags = &v
			at += 4
		}
		field := func(present uint32, fallback uint32) (uint32, bool) {
			if flags&present == 0 {
				return fallback, true
			}
			if len(run) < at+4 {
				return 0, false
			}
			at += 4
			return binary.BigEndian.Uint32(run[at-4:]), true
		}
		for range count {
			duration, ok1 := field(0x100, d.duration)
			_, ok2 := field(0x200, 0)
			sampleFlags, ok3 := field(0x400, d.flags)
			_, ok4 := field(0x800, 0)
			if !ok1 || !ok2 || !ok3 || !ok4 {
				return fragment{}, false
			}
			if first {
				if firstFlags != nil {
					sampleFlags = *firstFlags
				}
				f.sync = sampleFlags&sampleNonSync == 0
				first = false
			}
			f.duration += int64(duration)
		}
	}
	return f, !first
}
