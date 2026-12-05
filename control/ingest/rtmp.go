package ingest

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"net"
	"slices"
	"sync/atomic"
	"time"
)

// RTMP message types (Adobe's RTMP specification 1.0, sections 5.4 and 7.1).
const (
	rtmpSetChunkSize  = 1
	rtmpAbort         = 2
	rtmpAck           = 3
	rtmpUserControl   = 4
	rtmpWindowAckSize = 5
	rtmpPeerBandwidth = 6
	rtmpCommandAMF3   = 17
	rtmpCommand       = 20
)

const (
	// Version byte and 1536 bytes (C0 and C1), then 1536 more (C2).
	rtmpHandshake01 = 1537
	rtmpHandshake2  = 1536

	rtmpDefaultChunk = 128
	rtmpExtended     = 0xFFFFFF
	// Far more than OBS or ffmpeg use; each holds a partly received message.
	rtmpMaxChunkStreams = 16
	// The largest message before the key is accepted, and after.
	rtmpMaxCommand = 16 << 10
	rtmpMaxMessage = 0xFFFFFF

	// Callers at once per stream; more are dropped.
	maxRTMPPeers = 64
	// How long a caller has to send an accepted `publish`.
	rtmpPublishTimeout = 10 * time.Second
)

// RTMPProxy forwards RTMP publishers to one `moq import rtmp` listener once the
// stream name they publish, `rtmp://host:port/live/<key>`, holds a key that may
// publish its broadcast. The listener sees the broadcast name instead, so the
// key never reaches it.
//
// The handshake and the commands that lead up to `publish` pass through. Until
// the key is accepted, no media does. The proxy reads the caller's chunk stream
// message by message and writes it out again, because the key is also in
// commands that are dropped here (releaseStream, FCPublish and FCUnpublish).
type RTMPProxy struct {
	Broadcast string
	// The public socket callers connect to.
	Listener net.Listener
	// The moq listener's address.
	Backend string
	// Nil lets every caller through.
	Auth Authorizer
}

// Serve forwards connections until ctx ends or the listener fails.
func (p *RTMPProxy) Serve(ctx context.Context) error {
	zeroMetrics(p.Broadcast)
	stop := context.AfterFunc(ctx, func() { _ = p.Listener.Close() })
	defer stop()
	slots := make(chan struct{}, maxRTMPPeers)
	for {
		conn, err := p.Listener.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
			go func() {
				defer func() { <-slots }()
				p.handle(ctx, conn)
			}()
		default:
			_ = conn.Close()
		}
	}
}

// handle forwards one caller until either side closes.
func (p *RTMPProxy) handle(ctx context.Context, client net.Conn) {
	defer func() { _ = client.Close() }()
	var dialer net.Dialer
	backend, err := dialer.DialContext(ctx, "tcp", p.Backend)
	if err != nil {
		logf("%s: RTMP listener: %v", p.Broadcast, err)
		return
	}
	defer func() { _ = backend.Close() }()
	stop := context.AfterFunc(ctx, func() {
		_ = client.Close()
		_ = backend.Close()
	})
	defer stop()

	// The listener's replies go straight back. When it hangs up, so does the
	// caller, unless the proxy is about to tell the caller why it was refused.
	var refusing atomic.Bool
	replied := make(chan struct{})
	go func() {
		defer close(replied)
		_, _ = io.Copy(client, backend)
		if !refusing.Load() {
			_ = client.Close()
		}
	}()

	if p.Auth == nil {
		_, _ = io.Copy(backend, client)
		return
	}

	_ = client.SetReadDeadline(time.Now().Add(rtmpPublishTimeout))
	in := bufio.NewReader(client)
	for _, n := range []int64{rtmpHandshake01, rtmpHandshake2} {
		if _, err := io.CopyN(backend, in, n); err != nil {
			return
		}
	}
	chunks := newChunkReader(in, rtmpMaxCommand)
	size := rtmpDefaultChunk
	published := false
	for {
		m, err := chunks.next()
		if err != nil {
			if errors.Is(err, errChunkStream) {
				logf("%s: dropped an RTMP caller from %s: %v", p.Broadcast, client.RemoteAddr(), err)
			}
			return
		}
		switch m.kind {
		case rtmpSetChunkSize, rtmpAck, rtmpUserControl, rtmpWindowAckSize, rtmpPeerBandwidth:
		case rtmpCommand, rtmpCommandAMF3:
			name, transaction, args, ok := command(m)
			if !ok {
				return
			}
			switch name {
			case "connect":
				// The listener needs only an app name. The caller's URL could hold
				// the key if the streamer put it in the wrong field.
				m.kind, m.payload = rtmpCommand, amf("connect", transaction, map[string]string{"app": "live"})
			case "createStream", "closeStream", "deleteStream":
			case "publish":
				if published {
					return
				}
				// A null command object, then the stream name.
				key := ""
				if len(args) > 0 && (args[0] == amfNull || args[0] == amfUndefined) {
					key, _, _ = amfReadString(args[1:])
				}
				outcome := check(ctx, p.Auth, p.Broadcast, key)
				keyChecks.WithLabelValues(p.Broadcast, "rtmp", outcome.label()).Inc()
				if outcome != allowed {
					logf("%s: refused an RTMP publisher from %s: %s", p.Broadcast, client.RemoteAddr(), outcome)
					refusing.Store(true)
					// For the rest of this connection, in case the caller stops reading.
					_ = client.SetDeadline(time.Now().Add(time.Second))
					_ = backend.Close()
					<-replied
					refuse(client, in, m.stream, outcome)
					return
				}
				m.kind, m.payload = rtmpCommand, amf("publish", transaction, nil, p.Broadcast, "live")
				published = true
				chunks.limit = rtmpMaxMessage
				_ = client.SetReadDeadline(time.Time{})
			default:
				continue
			}
		default:
			// Audio, video and metadata.
			if !published {
				continue
			}
		}
		if _, err := backend.Write(appendMessage(nil, m, size)); err != nil {
			return
		}
		// The new size applies to the chunks after the message that sets it.
		if m.kind == rtmpSetChunkSize {
			size = chunks.size
		}
	}
}

// refuse answers a `publish` with an error status, which ffmpeg and OBS report
// before they give up.
func refuse(client net.Conn, in io.Reader, stream uint32, outcome decision) {
	const size = 4096
	chunkSize := &rtmpMessage{chunkStream: 2, kind: rtmpSetChunkSize, payload: binary.BigEndian.AppendUint32(nil, size)}
	status := &rtmpMessage{chunkStream: 5, kind: rtmpCommand, stream: stream, payload: amf("onStatus", 0, nil, map[string]string{
		"level":       "error",
		"code":        "NetStream.Publish.Denied",
		"description": outcome.rtmpReason(),
	})}
	if _, err := client.Write(appendMessage(appendMessage(nil, chunkSize, rtmpDefaultChunk), status, size)); err != nil {
		return
	}
	// Closing with unread input resets the connection, which can lose the reply.
	if tcp, ok := client.(*net.TCPConn); ok {
		_ = tcp.CloseWrite()
	}
	_, _ = io.Copy(io.Discard, in)
}

func (d decision) rtmpReason() string {
	switch d {
	case forbidden:
		return "that stream key is for another channel"
	case unavailable:
		return "cannot check stream keys now; try again"
	}
	return "publish with your stream key as the stream name"
}

type rtmpMessage struct {
	chunkStream uint32
	kind        byte
	stream      uint32
	timestamp   uint32
	payload     []byte
}

// errChunkStream means the caller sent something the proxy will not forward.
var errChunkStream = errors.New("bad RTMP chunk stream")

// chunkReader puts a caller's chunks back together into messages (section 5.3).
type chunkReader struct {
	in *bufio.Reader
	// The caller's chunk size.
	size int
	// The largest message accepted.
	limit   int
	streams map[uint32]*chunkState
}

type chunkState struct {
	timestamp, delta uint32
	length           int
	kind             byte
	stream           uint32
	extended         bool
	// The message received so far; nil between messages.
	partial []byte
}

func newChunkReader(in *bufio.Reader, limit int) *chunkReader {
	return &chunkReader{in: in, size: rtmpDefaultChunk, limit: limit, streams: map[uint32]*chunkState{}}
}

// next returns the next complete message. It applies the chunk size and abort
// messages that change how later chunks are read, and does not return aborts.
func (c *chunkReader) next() (*rtmpMessage, error) {
	for {
		m, err := c.chunk()
		if err != nil {
			return nil, err
		}
		if m == nil {
			continue
		}
		switch m.kind {
		case rtmpSetChunkSize:
			if len(m.payload) < 4 {
				return nil, fmt.Errorf("%w: short chunk size", errChunkStream)
			}
			size := int(binary.BigEndian.Uint32(m.payload) &^ (1 << 31))
			if size < 1 {
				return nil, fmt.Errorf("%w: chunk size %d", errChunkStream, size)
			}
			c.size = min(size, rtmpMaxMessage)
		case rtmpAbort:
			if len(m.payload) >= 4 {
				if s := c.streams[binary.BigEndian.Uint32(m.payload)]; s != nil {
					s.partial = nil
				}
			}
			continue
		}
		return m, nil
	}
}

// chunk reads one chunk and returns the message it completes, if any.
func (c *chunkReader) chunk() (*rtmpMessage, error) {
	var buf [11]byte
	read := func(n int) ([]byte, error) {
		_, err := io.ReadFull(c.in, buf[:n])
		return buf[:n], err
	}
	b, err := read(1)
	if err != nil {
		return nil, err
	}
	format, id := b[0]>>6, uint32(b[0]&0x3f)
	if id < 2 {
		n := int(id) + 1
		if b, err = read(n); err != nil {
			return nil, err
		}
		id = 64 + uint32(b[0])
		if n == 2 {
			id += uint32(b[1]) << 8
		}
	}
	s := c.streams[id]
	if s == nil {
		// librtmp may open a chunk stream without a message stream id (format 1).
		if format > 1 {
			return nil, fmt.Errorf("%w: chunk stream %d starts without a length", errChunkStream, id)
		}
		if len(c.streams) == rtmpMaxChunkStreams {
			return nil, fmt.Errorf("%w: too many chunk streams", errChunkStream)
		}
		s = &chunkState{}
		c.streams[id] = s
	}
	if s.partial != nil && format != 3 {
		return nil, fmt.Errorf("%w: new header inside a message", errChunkStream)
	}
	var field uint32
	if format < 3 {
		if b, err = read([]int{11, 7, 3}[format]); err != nil {
			return nil, err
		}
		field = uint24(b)
		s.extended = field == rtmpExtended
		if format < 2 {
			s.length, s.kind = int(uint24(b[3:])), b[6]
		}
		if format == 0 {
			s.stream = binary.LittleEndian.Uint32(b[7:])
		}
	}
	if s.extended {
		if b, err = read(4); err != nil {
			return nil, err
		}
		field = binary.BigEndian.Uint32(b)
	}
	if s.partial == nil {
		switch {
		case format == 0:
			s.timestamp, s.delta = field, field
		case format < 3:
			s.delta = field
			s.timestamp += field
		default:
			if s.extended {
				s.delta = field
			}
			s.timestamp += s.delta
		}
		if s.length > c.limit {
			return nil, fmt.Errorf("%w: a message of %d bytes", errChunkStream, s.length)
		}
		s.partial = []byte{}
	}
	have := len(s.partial)
	n := min(c.size, s.length-have)
	s.partial = slices.Grow(s.partial, n)[:have+n]
	if _, err := io.ReadFull(c.in, s.partial[have:]); err != nil {
		return nil, err
	}
	if len(s.partial) < s.length {
		return nil, nil
	}
	m := &rtmpMessage{chunkStream: id, kind: s.kind, stream: s.stream, timestamp: s.timestamp, payload: s.partial}
	s.partial = nil
	return m, nil
}

// appendMessage appends m as chunks of at most size bytes. The first chunk has
// a full header, so it depends on nothing sent before it.
func appendMessage(out []byte, m *rtmpMessage, size int) []byte {
	basic := func(format byte) {
		switch id := m.chunkStream; {
		case id < 64:
			out = append(out, format<<6|byte(id))
		case id < 320:
			out = append(out, format<<6, byte(id-64))
		default:
			out = append(out, format<<6|1, byte(id-64), byte((id-64)>>8))
		}
	}
	extended := m.timestamp >= rtmpExtended
	basic(0)
	out = appendUint24(out, min(m.timestamp, rtmpExtended))
	out = appendUint24(out, uint32(len(m.payload)))
	out = append(out, m.kind)
	out = binary.LittleEndian.AppendUint32(out, m.stream)
	for off := 0; ; {
		if extended {
			out = binary.BigEndian.AppendUint32(out, m.timestamp)
		}
		n := min(size, len(m.payload)-off)
		out = append(out, m.payload[off:off+n]...)
		if off += n; off == len(m.payload) {
			return out
		}
		basic(3)
	}
}

func uint24(b []byte) uint32 { return uint32(b[0])<<16 | uint32(b[1])<<8 | uint32(b[2]) }

func appendUint24(b []byte, v uint32) []byte { return append(b, byte(v>>16), byte(v>>8), byte(v)) }

// The AMF0 types RTMP commands use here.
const (
	amfNumber    = 0
	amfString    = 2
	amfObject    = 3
	amfNull      = 5
	amfUndefined = 6
	amfObjectEnd = 9
)

// command reads a command message's name and transaction id, and returns the
// values after them.
func command(m *rtmpMessage) (name string, transaction float64, args []byte, ok bool) {
	b := m.payload
	// An AMF3 command message starts with a zero byte, then holds AMF0.
	if m.kind == rtmpCommandAMF3 && len(b) > 0 {
		b = b[1:]
	}
	name, b, ok = amfReadString(b)
	if !ok || len(b) < 9 || b[0] != amfNumber {
		return "", 0, nil, false
	}
	return name, math.Float64frombits(binary.BigEndian.Uint64(b[1:])), b[9:], true
}

func amfReadString(b []byte) (s string, rest []byte, ok bool) {
	if len(b) < 3 || b[0] != amfString {
		return "", nil, false
	}
	end := 3 + int(binary.BigEndian.Uint16(b[1:]))
	if end > len(b) {
		return "", nil, false
	}
	return string(b[3:end]), b[end:], true
}

// amf encodes values as AMF0: strings, numbers (float64 or int), nil, and
// objects with string properties.
func amf(values ...any) []byte {
	var out []byte
	text := func(s string) {
		out = binary.BigEndian.AppendUint16(out, uint16(len(s)))
		out = append(out, s...)
	}
	number := func(f float64) {
		out = binary.BigEndian.AppendUint64(append(out, amfNumber), math.Float64bits(f))
	}
	for _, value := range values {
		switch v := value.(type) {
		case string:
			out = append(out, amfString)
			text(v)
		case float64:
			number(v)
		case int:
			number(float64(v))
		case nil:
			out = append(out, amfNull)
		case map[string]string:
			out = append(out, amfObject)
			for _, key := range slices.Sorted(maps.Keys(v)) {
				text(key)
				out = append(out, amfString)
				text(v[key])
			}
			out = append(out, 0, 0, amfObjectEnd)
		default:
			panic(fmt.Sprintf("amf: cannot encode %T", v))
		}
	}
	return out
}
