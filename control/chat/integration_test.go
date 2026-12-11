package chat_test

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/centrifugal/centrifuge-go"
	"github.com/nats-io/nats.go"

	"github.com/subculture-collective/zaal/control/chat"
	"github.com/subculture-collective/zaal/control/internal/chattoken"
)

// The delivery budget from the acceptance criteria.
const maxDelivery = 500 * time.Millisecond

var secret = []byte("a secret only the tests and gateways know")

// unlimited keeps the per-user rate limit and sampling out of tests of other
// things.
var unlimited = chat.Config{UserBurst: 1000, BatchRate: 1000}

// TestChatThroughGateways runs the pinned nats-server and two Centrifugo
// gateways with deploy/chat/centrifugo.json, and talks to them over WebSockets.
// Ports are free ones picked by the kernel, or four from CHAT_TEST_PORT up.
func TestChatThroughGateways(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	gateways := startStack(ctx, t, unlimited).gateways

	// Two clients on different gateways: messages cross NATS.
	alice := join(ctx, t, gateways[0], viewer("alice"), "chat:test.hang")
	bob := join(ctx, t, gateways[1], viewer("bob"), "chat:test.hang")
	if got := alice.history(ctx, t); len(got.Messages) != 0 || len(got.Deleted) != 0 {
		t.Fatalf("history of a new channel = %+v, want nothing", got)
	}

	var sent []chat.Message
	var slowest time.Duration
	for i := range 20 {
		from, to := alice, bob
		if i%2 == 1 {
			from, to = bob, alice
		}
		text := fmt.Sprintf("message %d", i)
		start := time.Now()
		ack := from.send(ctx, t, text)
		got := to.next(ctx, t)
		took := got.at.Sub(start)
		slowest = max(slowest, took)

		if took > maxDelivery {
			t.Errorf("%q took %v to reach %s, want at most %v", text, took, to.name, maxDelivery)
		}
		if !reflect.DeepEqual(got.msg, ack) || ack.User != from.name || ack.UserID != from.id || ack.Text != text || ack.Channel != "chat:test.hang" || ack.ID == "" {
			t.Fatalf("delivered %+v, acknowledged %+v", got.msg, ack)
		}
		// A viewer has a name colour and no badges.
		if ack.Color == "" || ack.Badges == nil || len(ack.Badges) != 0 || i > 1 && ack.Color != sent[i-2].Color {
			t.Fatalf("%s sent %#v, want their colour and no badges", from.name, ack)
		}
		if ack.ReceivedAtMS < start.UnixMilli() || ack.ReceivedAtMS > got.at.UnixMilli() {
			t.Fatalf("received_at_ms = %d, want between %d and %d", ack.ReceivedAtMS, start.UnixMilli(), got.at.UnixMilli())
		}
		// The sender gets its own message from the channel too.
		if own := from.next(ctx, t); !reflect.DeepEqual(own.msg, ack) {
			t.Fatalf("sender got %+v, want %+v", own.msg, ack)
		}
		sent = append(sent, ack)
	}
	t.Logf("20 messages sent over WebSocket reached the other client in at most %v", slowest)

	// A guest reads the history and the channel, and cannot send.
	guest := join(ctx, t, gateways[1], guest(), "chat:test.hang")
	if got := guest.history(ctx, t).Messages; !reflect.DeepEqual(got, sent) {
		t.Fatalf("history on join = %+v, want %+v", got, sent)
	}
	guest.refused(ctx, t, "chat:send", map[string]any{"text": "hi"}, 401, "sign in to send messages")
	sent = append(sent, alice.send(ctx, t, "hello guest"))
	if got := guest.next(ctx, t).msg; !reflect.DeepEqual(got, sent[len(sent)-1]) {
		t.Fatalf("guest got %+v, want %+v", got, sent[len(sent)-1])
	}

	// History keeps only the latest messages, and channels are separate.
	for i := range chat.HistorySize {
		sent = append(sent, alice.send(ctx, t, fmt.Sprintf("more %d", i)))
	}
	if got, want := guest.history(ctx, t).Messages, sent[len(sent)-chat.HistorySize:]; !reflect.DeepEqual(got, want) {
		t.Fatalf("history after %d messages = %+v, want the last %d", len(sent), got, chat.HistorySize)
	}
	dave := join(ctx, t, gateways[0], viewer("dave"), "chat:test")
	if got := dave.history(ctx, t).Messages; len(got) != 0 {
		t.Fatalf("history of another channel = %+v, want none", got)
	}

	// Nothing reaches a channel without passing the chat service.
	if _, err := alice.sub.Publish(ctx, []byte(`{"text":"unstamped"}`)); err == nil {
		t.Error("a client published to the channel directly")
	}
	for _, channel := range []string{"chat:>", "chat:*", "chat:test:hang", "chatlog:test"} {
		if err := subscribe(ctx, t, alice.client, channel, nil); err == nil {
			t.Errorf("subscribed to %q", channel)
		}
	}

	// A token signed with another secret connects nobody.
	forged, err := chattoken.Sign([]byte("not the secret the gateways were given!"), "user-mallory",
		chattoken.Identity{Name: "mallory", Role: "admin"}, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	mallory := centrifuge.NewJsonClient(gateways[0], centrifuge.Config{Token: forged})
	t.Cleanup(mallory.Close)
	disconnected := make(chan string, 1)
	mallory.OnDisconnected(func(e centrifuge.DisconnectedEvent) { disconnected <- e.Reason })
	if err := mallory.Connect(); err != nil {
		t.Fatal(err)
	}
	select {
	case reason := <-disconnected:
		if reason != "invalid token" {
			t.Errorf("a forged token was disconnected for %q", reason)
		}
	case <-time.After(5 * time.Second):
		t.Error("a forged token stayed connected")
	}
}

type delivery struct {
	msg chat.Message
	at  time.Time
}

type received struct {
	batch chat.Batch
	at    time.Time
}

type account struct {
	name, role string
}

func viewer(name string) account    { return account{name, "viewer"} }
func moderator(name string) account { return account{name, "moderator"} }
func guest() account                { return account{name: "guest"} }

type member struct {
	id, name, channel string
	client            *centrifuge.Client
	sub               *centrifuge.Subscription
	inbox             chan delivery
	batches           chan received
	events            chan chat.Event
}

// join connects a WebSocket client to a gateway and subscribes it to a channel.
func join(ctx context.Context, t *testing.T, gateway string, who account, channel string) *member {
	t.Helper()
	m := connect(t, gateway, who, channel)
	if m == nil {
		t.FailNow()
	}
	err := subscribe(ctx, t, m.client, channel, func(sub *centrifuge.Subscription) {
		m.sub = sub
		sub.OnPublication(func(e centrifuge.PublicationEvent) { m.receive(t, e.Data, time.Now()) })
	})
	if err != nil {
		t.Fatalf("%s join %s: %v", who.name, channel, err)
	}
	return m
}

// connect connects a client to a gateway; an account with a token such as
// controld issues, a guest without one. It returns nil, having failed the test,
// if it cannot. It is safe to call from any goroutine.
func connect(t *testing.T, gateway string, who account, channel string) *member {
	t.Helper()
	m := &member{
		name: who.name, channel: channel,
		inbox:   make(chan delivery, 4*chat.HistorySize),
		batches: make(chan received, 256),
		events:  make(chan chat.Event, 16),
	}
	var config centrifuge.Config
	if who.role != "" {
		m.id = "user-" + who.name
		var err error
		config.Token, err = chattoken.Sign(secret, m.id, chattoken.Identity{Name: who.name, Role: who.role}, time.Now().Add(chattoken.TTL))
		if err != nil {
			t.Error(err)
			return nil
		}
	}
	m.client = centrifuge.NewJsonClient(gateway, config)
	t.Cleanup(m.client.Close)
	if err := m.client.Connect(); err != nil {
		t.Errorf("connect %s: %v", who.name, err)
		return nil
	}
	return m
}

// receive sorts a publication into the member's batches and their messages, or
// moderator actions. Nothing blocks: a full channel means no one reads this
// member's any more.
func (m *member) receive(t *testing.T, data []byte, at time.Time) {
	var event chat.Event
	if err := json.Unmarshal(data, &event); err != nil || event.Type == "" {
		t.Errorf("publication %q: %v", data, err)
		return
	}
	if event.Type != "batch" {
		offer(m.events, event)
		return
	}
	got := received{at: at}
	if err := json.Unmarshal(data, &got.batch); err != nil || got.batch.Channel != m.channel {
		t.Errorf("batch %q: %v", data, err)
	}
	offer(m.batches, got)
	for _, msg := range got.batch.Messages {
		offer(m.inbox, delivery{msg, at})
	}
}

func offer[T any](to chan T, value T) {
	select {
	case to <- value:
	default:
	}
}

// subscribe waits until the gateway accepts or refuses the subscription.
func subscribe(ctx context.Context, t *testing.T, client *centrifuge.Client, channel string, setUp func(*centrifuge.Subscription)) error {
	t.Helper()
	sub, err := client.NewSubscription(channel)
	if err != nil {
		return err
	}
	result := make(chan error, 8)
	report := func(err error) {
		select {
		case result <- err:
		default:
		}
	}
	sub.OnSubscribed(func(centrifuge.SubscribedEvent) { report(nil) })
	sub.OnError(func(e centrifuge.SubscriptionErrorEvent) { report(e.Error) })
	sub.OnUnsubscribed(func(e centrifuge.UnsubscribedEvent) { report(fmt.Errorf("unsubscribed: %s", e.Reason)) })
	if setUp != nil {
		setUp(sub)
	}
	if err := sub.Subscribe(); err != nil {
		return err
	}
	select {
	case err := <-result:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// call makes an RPC for the member's channel, which fields may override.
func (m *member) call(ctx context.Context, t *testing.T, method string, fields map[string]any, response any) error {
	t.Helper()
	request := map[string]any{"channel": m.channel}
	maps.Copy(request, fields)
	data, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	result, err := m.client.RPC(ctx, method, data)
	if err != nil {
		return err
	}
	if response == nil {
		return nil
	}
	return json.Unmarshal(result.Data, response)
}

func (m *member) rpc(ctx context.Context, t *testing.T, method string, fields map[string]any, response any) {
	t.Helper()
	if err := m.call(ctx, t, method, fields, response); err != nil {
		t.Fatalf("%s %s %v: %v", m.name, method, fields, err)
	}
}

// refused expects the service to refuse a call with this code and reason.
func (m *member) refused(ctx context.Context, t *testing.T, method string, fields map[string]any, code uint32, reason string) {
	t.Helper()
	err := m.call(ctx, t, method, fields, nil)
	var refusal *centrifuge.Error
	if !errors.As(err, &refusal) || refusal.Code != code || !strings.Contains(refusal.Message, reason) {
		t.Fatalf("%s %s %v: %v, want refusal %d %q", m.name, method, fields, err, code, reason)
	}
}

func (m *member) send(ctx context.Context, t *testing.T, text string) chat.Message {
	t.Helper()
	var msg chat.Message
	m.rpc(ctx, t, "chat:send", map[string]any{"text": text}, &msg)
	return msg
}

func (m *member) history(ctx context.Context, t *testing.T) chat.History {
	t.Helper()
	var history chat.History
	m.rpc(ctx, t, "chat:history", nil, &history)
	return history
}

func (m *member) next(ctx context.Context, t *testing.T) delivery {
	t.Helper()
	select {
	case d := <-m.inbox:
		return d
	case <-ctx.Done():
		t.Fatalf("%s got no message: %v", m.name, ctx.Err())
		return delivery{}
	}
}

func (m *member) nextEvent(ctx context.Context, t *testing.T) chat.Event {
	t.Helper()
	select {
	case event := <-m.events:
		return event
	case <-time.After(2 * time.Second):
		t.Fatalf("%s got no moderator action", m.name)
	case <-ctx.Done():
		t.Fatalf("%s got no moderator action: %v", m.name, ctx.Err())
	}
	return chat.Event{}
}

type stack struct {
	// gateways are the gateways' WebSocket URLs.
	gateways []string
	nc       *nats.Conn
	// restart replaces the chat service with a new one, as after a restart.
	restart func()
}

// startStack runs nats-server, the chat service and two gateways.
func startStack(ctx context.Context, t *testing.T, config chat.Config) stack {
	t.Helper()
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	natsBin := binary(t, "NATS_SERVER_BIN", filepath.Join(root, ".tools/bin/nats-server"))
	centrifugoBin := binary(t, "CENTRIFUGO_BIN", filepath.Join(root, ".tools/bin/centrifugo"))
	ports := freePorts(t, 4)
	natsAddr, serviceAddr := ports[0], ports[1]
	natsURL := "nats://" + natsAddr

	start(t, natsBin, nil, "--addr", "127.0.0.1", "--port", port(natsAddr),
		"--jetstream", "--store_dir", t.TempDir())
	waitFor(ctx, t, "nats-server", func() error {
		conn, err := net.Dial("tcp", natsAddr)
		if err == nil {
			_ = conn.Close()
		}
		return err
	})

	nc, err := nats.Connect(natsURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(nc.Close)
	var handler atomic.Value
	var service *chat.Service
	stop := func() {
		if service != nil {
			service.Close()
		}
	}
	// Registered before the server's cleanup, so it runs after the server stops.
	t.Cleanup(func() { stop() })
	restart := func() {
		stop()
		if service, err = chat.New(ctx, nc, config); err != nil {
			t.Fatal(err)
		}
		handler.Store(service.Handler())
	}
	restart()
	listener, err := net.Listen("tcp", serviceAddr)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(
		func(w http.ResponseWriter, r *http.Request) { handler.Load().(http.Handler).ServeHTTP(w, r) })}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	s := stack{nc: nc, restart: restart}
	for _, addr := range ports[2:] {
		start(t, centrifugoBin, []string{
			"CENTRIFUGO_HTTP_SERVER_PORT=" + port(addr),
			"CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY=" + string(secret),
			"CENTRIFUGO_RPC_PROXY_ENDPOINT=http://" + serviceAddr + "/centrifugo/rpc",
			"CENTRIFUGO_BROKER_NATS_URL=" + natsURL,
		}, "--config", filepath.Join(root, "deploy/chat/centrifugo.json"))
		waitFor(ctx, t, "centrifugo", func() error {
			res, err := http.Get("http://" + addr + "/health")
			if err != nil {
				return err
			}
			defer res.Body.Close()
			_, _ = io.Copy(io.Discard, res.Body)
			if res.StatusCode != http.StatusOK {
				return fmt.Errorf("health: %s", res.Status)
			}
			return nil
		})
		s.gateways = append(s.gateways, "ws://"+addr+"/connection/websocket")
	}
	return s
}

func binary(t *testing.T, env, fallback string) string {
	t.Helper()
	path := cmp.Or(os.Getenv(env), fallback)
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("%v\nrun scripts/install-chat.sh, or set %s", err, env)
	}
	return path
}

// freePorts returns n loopback addresses nothing listens on.
func freePorts(t *testing.T, n int) []string {
	t.Helper()
	base := 0
	if value := os.Getenv("CHAT_TEST_PORT"); value != "" {
		var err error
		if base, err = strconv.Atoi(value); err != nil {
			t.Fatalf("CHAT_TEST_PORT: %v", err)
		}
	}
	var addrs []string
	var held []net.Listener // Kept open until all are picked, so they differ.
	for i := range n {
		p := 0
		if base != 0 {
			p = base + i
		}
		l, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(p))
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, l)
		addrs = append(addrs, l.Addr().String())
	}
	for _, l := range held {
		_ = l.Close()
	}
	return addrs
}

func port(addr string) string {
	return addr[strings.LastIndex(addr, ":")+1:]
}

// start runs a server until the test ends, and prints its output if the test fails.
func start(t *testing.T, path string, env []string, args ...string) {
	t.Helper()
	output, err := os.CreateTemp(t.TempDir(), "output")
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(path, args...)
	cmd.Env = append(os.Environ(), env...)
	cmd.Dir = t.TempDir()
	cmd.Stdout, cmd.Stderr = output, output
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		if t.Failed() {
			log, _ := os.ReadFile(output.Name())
			t.Logf("%s:\n%s", filepath.Base(path), log)
		}
		_ = output.Close()
	})
}

func waitFor(ctx context.Context, t *testing.T, name string, ready func() error) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		err := ready()
		if err == nil {
			return
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			t.Fatalf("%s did not become ready: %v", name, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}
