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
