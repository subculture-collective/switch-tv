package ingest

import (
	"bufio"
	"bytes"
	"io"
	"net"
	"reflect"
	"testing"
	"time"
)

func message(chunkStream uint32, kind byte, stream, timestamp uint32, payload []byte) *rtmpMessage {
	return &rtmpMessage{chunkStream: chunkStream, kind: kind, stream: stream, timestamp: timestamp, payload: payload}
}

func commandMessage(values ...any) *rtmpMessage {
	return message(3, rtmpCommand, 0, 0, amf(values...))
}

func TestRTMPChunks(t *testing.T) {
	// Headers of every format, two chunk streams interleaved, a new chunk size,
	// and an extended timestamp, as a caller may send them.
	long := bytes.Repeat([]byte("v"), 200)
	var wire []byte
	// Video on chunk stream 4, first of two chunks: full header.
	wire = append(wire, 0x04, 0, 0, 10, 0, 0, 200, 9, 1, 0, 0, 0)
	wire = append(wire, long[:128]...)
	// Audio on chunk stream 70 (a two-byte basic header), in between.
	wire = append(wire, 0x00, 6, 0, 0, 12, 0, 0, 2, 8, 1, 0, 0, 0, 'a', '1')
	wire = append(wire, 0xC4)
	wire = append(wire, long[128:]...)
	// Format 1: a delta, length and type. Format 2: a delta. Format 3: the same again.
	wire = append(wire, 0x40, 6, 0, 0, 20, 0, 0, 3, 8, 'a', 'b', '2')
	wire = append(wire, 0x80, 6, 0, 0, 25, 'a', 'b', '3')
	wire = append(wire, 0xC0, 6, 'a', 'b', '4')
	// A bigger chunk size, then a message past 2^24 ms in one chunk.
	wire = appendMessage(wire, message(2, rtmpSetChunkSize, 0, 0, []byte{0, 0, 1, 0}), 128)
	wire = appendMessage(wire, message(4, 9, 1, 0x01020304, long), 256)
	// librtmp may open a chunk stream without a message stream id.
	wire = append(wire, 0x42, 0, 0, 0, 0, 0, 1, rtmpUserControl, 'p')

	r := newChunkReader(bufio.NewReader(bytes.NewReader(wire)), rtmpMaxMessage)
	for i, want := range []*rtmpMessage{
		message(70, 8, 1, 12, []byte("a1")),
		message(4, 9, 1, 10, long),
		message(70, 8, 1, 32, []byte("ab2")),
		message(70, 8, 1, 57, []byte("ab3")),
		message(70, 8, 1, 82, []byte("ab4")),
		message(2, rtmpSetChunkSize, 0, 0, []byte{0, 0, 1, 0}),
		message(4, 9, 1, 0x01020304, long),
		message(2, rtmpUserControl, 0, 0, []byte("p")),
	} {
		got, err := r.next()
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("message %d: %+v %v, want %+v", i, got, err, want)
		}
	}

	// A long message with an extended timestamp repeats it in every chunk.
	m := message(400, 9, 1, 0xFFFFFF+5, long)
	got, err := newChunkReader(bufio.NewReader(bytes.NewReader(appendMessage(nil, m, 128))), rtmpMaxMessage).next()
	if err != nil || !reflect.DeepEqual(got, m) {
		t.Fatalf("round trip: %+v %v", got, err)
	}

	for what, wire := range map[string][]byte{
		"over the limit":   appendMessage(nil, message(3, rtmpCommand, 0, 0, long), 128),
		"no first header":  {0xC3},
		"header mid-chunk": append(appendMessage(nil, message(3, 9, 0, 0, long), 128)[:140], 0x03),
	} {
		limit := 1000
		if what == "over the limit" {
			limit = 100
		}
		if _, err := newChunkReader(bufio.NewReader(bytes.NewReader(wire)), limit).next(); err == nil {
			t.Errorf("%s: accepted", what)
		}
	}
}

func TestRTMP(t *testing.T) {
	backend, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = backend.Close() }()
	public, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	proxy := &RTMPProxy{Broadcast: "alice.hang", Listener: public, Backend: backend.Addr().String(), Auth: testKeys}
	go func() { _ = proxy.Serve(t.Context()) }()

	// The fake listener hands over everything each connection sent it.
	received := make(chan []byte, 16)
	go func() {
		for {
			conn, err := backend.Accept()
			if err != nil {
				return
			}
			go func() {
				b, _ := io.ReadAll(conn)
				_ = conn.Close()
				received <- b
			}()
		}
	}()
	listenerGot := func(what string) []*rtmpMessage {
		t.Helper()
		select {
		case b := <-received:
			if bytes.Contains(b, []byte("-key")) {
				t.Fatalf("%s: a key reached the listener", what)
			}
			if len(b) < rtmpHandshake01+rtmpHandshake2 {
				t.Fatalf("%s: the listener got %d bytes", what, len(b))
			}
			r := newChunkReader(bufio.NewReader(bytes.NewReader(b[rtmpHandshake01+rtmpHandshake2:])), rtmpMaxMessage)
			var messages []*rtmpMessage
			for {
				m, err := r.next()
				if err == io.EOF {
					return messages
				}
				if err != nil {
					t.Fatalf("%s: %v", what, err)
				}
				messages = append(messages, m)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: the listener's connection stayed open", what)
		}
		return nil
	}

	video := message(4, 9, 1, 40, bytes.Repeat([]byte("v"), 500))
	// What ffmpeg and OBS send, with the key where a streamer puts it and, once,
	// where they should not.
	publish := func(key string) (net.Conn, []byte) {
		t.Helper()
		conn, err := net.Dial("tcp4", public.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		b := make([]byte, rtmpHandshake01+rtmpHandshake2)
		size := rtmpDefaultChunk
		send := func(m *rtmpMessage) { b = appendMessage(b, m, size) }
		send(commandMessage("connect", 1, map[string]string{"app": "carol-key", "tcUrl": "rtmp://host/carol-key"}))
		send(message(2, rtmpSetChunkSize, 0, 0, []byte{0, 0, 0x10, 0}))
		size = 4096
		send(commandMessage("releaseStream", 2, nil, key))
		send(commandMessage("FCPublish", 3, nil, key))
		send(commandMessage("createStream", 4, nil))
		send(message(4, 9, 1, 0, []byte("early media")))
		publish := commandMessage("publish", 5, nil, key, "live")
		publish.stream = 1
		send(publish)
		_, err = conn.Write(b)
		if err != nil {
			t.Fatal(err)
		}
		tail := appendMessage(nil, video, size)
		tail = appendMessage(tail, commandMessage("FCUnpublish", 6, nil, key), size)
		tail = appendMessage(tail, commandMessage("deleteStream", 7, nil, 1), size)
		return conn, tail
	}
	names := func(messages []*rtmpMessage) []string {
		var out []string
		for _, m := range messages {
			if m.kind == rtmpCommand {
				name, _, _, _ := command(m)
				out = append(out, name)
			} else {
				out = append(out, map[byte]string{rtmpSetChunkSize: "chunk size", 9: "video"}[m.kind])
			}
		}
		return out
	}

	before := admissions("rtmp")
	for _, c := range []struct{ what, key, reason string }{
		{"no key", "", "publish with your stream key as the stream name"},
		{"unknown key", "nope", "publish with your stream key as the stream name"},
		{"another channel's key", "bob-key", "that stream key is for another channel"},
		{"control plane down", "down", "cannot check stream keys now; try again"},
	} {
		conn, _ := publish(c.key)
		r := newChunkReader(bufio.NewReader(conn), rtmpMaxMessage)
		if m, err := r.next(); err != nil || m.kind != rtmpSetChunkSize {
			t.Fatalf("%s: %+v %v", c.what, m, err)
		}
		status, err := r.next()
		if err != nil {
			t.Fatalf("%s: %v", c.what, err)
		}
		if name, _, _, _ := command(status); name != "onStatus" || status.stream != 1 ||
			!bytes.Contains(status.payload, []byte("NetStream.Publish.Denied")) || !bytes.Contains(status.payload, []byte(c.reason)) {
			t.Fatalf("%s: refusal = %q", c.what, status.payload)
		}
		if _, err := r.next(); err != io.EOF {
			t.Fatalf("%s: after the refusal: %v", c.what, err)
		}
		_ = conn.Close()
		if got := names(listenerGot(c.what)); !reflect.DeepEqual(got, []string{"connect", "chunk size", "createStream"}) {
			t.Fatalf("%s: the listener got %q", c.what, got)
		}
	}

	conn, tail := publish("alice-key")
	if _, err := conn.Write(tail); err != nil {
		t.Fatal(err)
	}
	_ = conn.(*net.TCPConn).CloseWrite()
	messages := listenerGot("valid key")
	if got := names(messages); !reflect.DeepEqual(got, []string{"connect", "chunk size", "createStream", "publish", "video", "deleteStream"}) {
		t.Fatalf("the listener got %q", got)
	}
	want := amf("publish", 5, nil, "alice.hang", "live")
	if p := messages[3]; p.stream != 1 || !bytes.Equal(p.payload, want) {
		t.Fatalf("publish = %d %q", p.stream, p.payload)
	}
	if !reflect.DeepEqual(messages[4], video) {
		t.Fatalf("media changed to %+v", messages[4])
	}
	checkAdmissions(t, "rtmp", before, map[string]float64{"allowed": 1, "unauthorized": 2, "forbidden": 1, "unavailable": 1})

	// One connection publishes once: a second publish is not checked, it ends it.
	conn, _ = publish("alice-key")
	if _, err := conn.Write(appendMessage(nil, commandMessage("publish", 8, nil, "bob-key"), 4096)); err != nil {
		t.Fatal(err)
	}
	if got := names(listenerGot("second publish")); !reflect.DeepEqual(got, []string{"connect", "chunk size", "createStream", "publish"}) {
		t.Fatalf("second publish: the listener got %q", got)
	}
}
