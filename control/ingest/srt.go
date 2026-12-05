package ingest

import (
	"context"
	"encoding/binary"
	"errors"
	"log"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

var logf = log.Printf

// The SRT handshake, as offsets from the start of a UDP payload
// (draft-sharabayko-srt-01, section 3.2.1). A handshake is a control packet of
// type 0; its 48-byte body follows the 16-byte header, and in version 5 the
// extensions follow the body.
const (
	hsDestSocket = 12
	hsVersion    = 16
	hsExtFlags   = 22
	hsType       = 36
	hsSocketID   = 40
	hsExtensions = 64

	hsConclusion  = 0xFFFFFFFF
	extStreamID   = 5
	extFlagConfig = 0x0004
)

// Rejection reasons, from libsrt's SRT_REJX_* codes. A caller such as ffmpeg
// reports them when it gives up.
const (
	rejectUnauthorized = 1401
	rejectForbidden    = 1403
	rejectUnavailable  = 1503
)

const (
	// Callers at once per stream; more are dropped. Each holds a socket.
	maxSRTPeers = 64
	// A caller that sends nothing for this long is forgotten. SRT sends a
	// keepalive every second.
	srtIdle = 10 * time.Second
)

// SRTProxy forwards SRT callers to one `moq import srt` listener once their
// stream id holds a key that may publish its broadcast. The stream id the
// listener sees is the broadcast name, so the key never reaches it.
//
// It reads each caller's conclusion handshake, the packet that carries the
// stream id, and either passes it on or answers with a rejection. Until then
// only handshake packets pass, so no media reaches the listener unchecked.
type SRTProxy struct {
	Broadcast string
	// The public socket callers send to.
	Conn *net.UDPConn
	// The listener's address.
	Backend *net.UDPAddr
	// Nil lets every caller through.
	Auth Authorizer

	mu    sync.Mutex
	peers map[netip.AddrPort]*srtPeer
}

type srtPeer struct {
	addr netip.AddrPort
	in   chan []byte
	// Connected to the listener, so its replies come back on it.
	up *net.UDPConn
}

// Serve forwards packets until ctx ends or the socket fails.
func (s *SRTProxy) Serve(ctx context.Context) error {
	zeroMetrics(s.Broadcast)
	stop := context.AfterFunc(ctx, func() { _ = s.Conn.Close() })
	defer stop()
	buf := make([]byte, 64<<10)
	for {
		n, addr, err := s.Conn.ReadFromUDPAddrPort(buf)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		peer := s.peer(ctx, addr)
		if peer == nil {
			continue
		}
		select {
		case peer.in <- slices.Clone(buf[:n]):
		default:
			// A full queue drops the packet, as a congested network would.
			srtDropped.WithLabelValues(s.Broadcast).Inc()
		}
	}
}

func (s *SRTProxy) peer(ctx context.Context, addr netip.AddrPort) *srtPeer {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p, ok := s.peers[addr]; ok {
		return p
	}
	if len(s.peers) >= maxSRTPeers {
		return nil
	}
	up, err := net.DialUDP("udp", nil, s.Backend)
	if err != nil {
		logf("%s: SRT listener: %v", s.Broadcast, err)
		return nil
	}
	_ = up.SetReadBuffer(1 << 20)
	p := &srtPeer{addr: addr, in: make(chan []byte, 1024), up: up}
	if s.peers == nil {
		s.peers = make(map[netip.AddrPort]*srtPeer)
	}
	s.peers[addr] = p
	srtCallers.WithLabelValues(s.Broadcast).Inc()
	go s.run(ctx, p)
	return p
}

// run handles one caller until it goes quiet.
func (s *SRTProxy) run(ctx context.Context, p *srtPeer) {
	defer func() {
		s.mu.Lock()
		delete(s.peers, p.addr)
		s.mu.Unlock()
		srtCallers.WithLabelValues(s.Broadcast).Dec()
		_ = p.up.Close()
	}()
	go s.answer(p)

	// The last stream id checked and its outcome. A caller repeats its
	// conclusion until it hears back, so each id is checked once.
	var (
		checked bool
		lastID  string
		outcome decision
	)
	idle := time.NewTimer(srtIdle)
	defer idle.Stop()
	for {
		var pkt []byte
		select {
		case <-ctx.Done():
			return
		case <-idle.C:
			return
		case pkt = <-p.in:
			idle.Reset(srtIdle)
		}
		if s.Auth != nil {
			switch {
			case isConclusion(pkt):
				id, rest, ok := streamID(pkt)
				if !checked || id != lastID {
					checked, lastID, outcome = true, id, unauthorized
					if ok {
						outcome = check(ctx, s.Auth, s.Broadcast, id)
					}
					keyChecks.WithLabelValues(s.Broadcast, "srt", outcome.label()).Inc()
					if outcome != allowed {
						logf("%s: refused an SRT caller from %s: %s", s.Broadcast, p.addr, outcome)
					}
				}
				if outcome != allowed {
					_, _ = s.Conn.WriteToUDPAddrPort(rejection(pkt, outcome.srtReason()), p.addr)
					continue
				}
				pkt = withStreamID(rest, s.Broadcast)
			case isHandshake(pkt):
				// The induction, which the listener answers with a cookie.
			case !checked || outcome != allowed:
				continue
			}
		}
		if n, err := p.up.Write(pkt); err == nil {
			srtBytes.WithLabelValues(s.Broadcast).Add(float64(n))
		}
	}
}

// answer copies the listener's packets back to the caller.
func (s *SRTProxy) answer(p *srtPeer) {
	buf := make([]byte, 64<<10)
	for {
		n, err := p.up.Read(buf)
		if errors.Is(err, syscall.ECONNREFUSED) {
			// The listener is not up yet; the caller retries.
			continue
		}
		if err != nil {
			return
		}
		_, _ = s.Conn.WriteToUDPAddrPort(buf[:n], p.addr)
	}
}

func isHandshake(p []byte) bool {
	// The control bit and control type 0.
	return len(p) >= hsExtensions && binary.BigEndian.Uint16(p) == 0x8000
}

func isConclusion(p []byte) bool {
	return isHandshake(p) && binary.BigEndian.Uint32(p[hsType:]) == hsConclusion
}

// streamID returns a conclusion's stream id and the packet without it. It
// reports false for extensions that overrun the packet.
func streamID(p []byte) (id string, rest []byte, ok bool) {
	rest = slices.Clone(p[:hsExtensions])
	if binary.BigEndian.Uint32(p[hsVersion:]) != 5 {
		// Version 4 has no extensions, so no stream id.
		return "", rest, true
	}
	for off := hsExtensions; off < len(p); {
		if off+4 > len(p) {
			return "", nil, false
		}
		end := off + 4 + 4*int(binary.BigEndian.Uint16(p[off+2:]))
		if end > len(p) {
			return "", nil, false
		}
		if binary.BigEndian.Uint16(p[off:]) == extStreamID {
			id = strings.TrimRight(string(swapWords(p[off+4:end])), "\x00")
		} else {
			rest = append(rest, p[off:end]...)
		}
		off = end
	}
	return id, rest, true
}

// withStreamID appends a stream id extension to a conclusion that has none.
func withStreamID(p []byte, id string) []byte {
	padded := make([]byte, (len(id)+3)/4*4)
	copy(padded, id)
	out := slices.Grow(slices.Clone(p), 4+len(padded))
	out = binary.BigEndian.AppendUint16(out, extStreamID)
	out = binary.BigEndian.AppendUint16(out, uint16(len(padded)/4))
	out = append(out, swapWords(padded)...)
	flags := binary.BigEndian.Uint16(out[hsExtFlags:])
	binary.BigEndian.PutUint16(out[hsExtFlags:], flags|extFlagConfig)
	return out
}

// swapWords reverses the bytes of each 32-bit word, which is how SRT puts
// strings on the wire.
func swapWords(b []byte) []byte {
	out := make([]byte, len(b))
	for i := 0; i+4 <= len(b); i += 4 {
		out[i], out[i+1], out[i+2], out[i+3] = b[i+3], b[i+2], b[i+1], b[i]
	}
	return out
}

// rejection answers a conclusion with a handshake that refuses it, addressed
// to the caller's socket as the listener's reply would be.
func rejection(conclusion []byte, reason uint32) []byte {
	r := slices.Clone(conclusion[:hsExtensions])
	binary.BigEndian.PutUint32(r[hsDestSocket:], binary.BigEndian.Uint32(conclusion[hsSocketID:]))
	binary.BigEndian.PutUint16(r[hsExtFlags:], 0)
	binary.BigEndian.PutUint32(r[hsType:], reason)
	binary.BigEndian.PutUint32(r[hsSocketID:], 0)
	return r
}

func (d decision) srtReason() uint32 {
	switch d {
	case forbidden:
		return rejectForbidden
	case unavailable:
		return rejectUnavailable
	}
	return rejectUnauthorized
}

func (d decision) String() string {
	switch d {
	case allowed:
		return "allowed"
	case unauthorized:
		return "no valid stream key"
	case forbidden:
		return "a stream key for another broadcast"
	case unavailable:
		return "the control plane did not answer"
	}
	return "unknown"
}
