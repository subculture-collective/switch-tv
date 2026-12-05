package chat_test

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/centrifugal/centrifuge-go"
	"github.com/nats-io/nats.go"

	"github.com/subculture-collective/switch-tv/control/chat"
)

// The delivery budget from the acceptance criteria.
const maxDelivery = 500 * time.Millisecond

// TestChatThroughGateways runs the pinned nats-server and two Centrifugo
// gateways with deploy/chat/centrifugo.json, and talks to them over WebSockets.
// Ports are free ones picked by the kernel, or four from CHAT_TEST_PORT up.
func TestChatThroughGateways(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	gateways := startStack(ctx, t)

	// Two clients on different gateways: messages cross NATS.
	alice := join(ctx, t, gateways[0], "alice", "chat:test.hang")
	bob := join(ctx, t, gateways[1], "bob", "chat:test.hang")
	if got := alice.history(ctx, t); len(got) != 0 {
		t.Fatalf("history of a new channel = %v, want none", got)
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
		if got.msg != ack || ack.User != from.name || ack.Text != text || ack.Channel != "chat:test.hang" || ack.ID == "" {
			t.Fatalf("delivered %+v, acknowledged %+v", got.msg, ack)
		}
		if ack.ReceivedAtMS < start.UnixMilli() || ack.ReceivedAtMS > got.at.UnixMilli() {
			t.Fatalf("received_at_ms = %d, want between %d and %d", ack.ReceivedAtMS, start.UnixMilli(), got.at.UnixMilli())
		}
		// The sender gets its own message from the channel too.
		if own := from.next(ctx, t); own.msg != ack {
			t.Fatalf("sender got %+v, want %+v", own.msg, ack)
		}
		sent = append(sent, ack)
	}
	t.Logf("20 messages sent over WebSocket reached the other client in at most %v", slowest)

	carol := join(ctx, t, gateways[1], "carol", "chat:test.hang")
	if got := carol.history(ctx, t); !slices.Equal(got, sent) {
		t.Fatalf("history on join = %+v, want %+v", got, sent)
	}

	// History keeps only the latest messages, and channels are separate.
	for i := range chat.HistorySize {
		sent = append(sent, alice.send(ctx, t, fmt.Sprintf("more %d", i)))
	}
	if got, want := carol.history(ctx, t), sent[len(sent)-chat.HistorySize:]; !slices.Equal(got, want) {
		t.Fatalf("history after %d messages = %+v, want the last %d", len(sent), got, chat.HistorySize)
	}
	dave := join(ctx, t, gateways[0], "dave", "chat:test")
	if got := dave.history(ctx, t); len(got) != 0 {
		t.Fatalf("history of another channel = %+v, want none", got)
	}

	// Nothing reaches a channel without passing the chat service.
	if _, err := alice.sub.Publish(ctx, []byte(`{"text":"unstamped"}`)); err == nil {
		t.Error("a client published to the channel directly")
	}
	for _, channel := range []string{"chat:>", "chat:*", "chat:test:hang"} {
		if err := subscribe(ctx, t, alice.client, channel, nil); err == nil {
			t.Errorf("subscribed to %q", channel)
		}
	}
}

type delivery struct {
	msg chat.Message
	at  time.Time
}

type member struct {
	name, channel string
	client        *centrifuge.Client
	sub           *centrifuge.Subscription
	inbox         chan delivery
}

// join connects a WebSocket client to a gateway and subscribes it to a channel.
func join(ctx context.Context, t *testing.T, gateway, name, channel string) *member {
	t.Helper()
	data, err := json.Marshal(map[string]string{"name": name})
	if err != nil {
		t.Fatal(err)
	}
	client := centrifuge.NewJsonClient(gateway, centrifuge.Config{Data: data})
	t.Cleanup(client.Close)
	if err := client.Connect(); err != nil {
		t.Fatalf("connect %s: %v", name, err)
	}
	m := &member{name: name, channel: channel, client: client, inbox: make(chan delivery, 2*chat.HistorySize)}
	err = subscribe(ctx, t, client, channel, func(sub *centrifuge.Subscription) {
		m.sub = sub
		sub.OnPublication(func(e centrifuge.PublicationEvent) {
			d := delivery{at: time.Now()}
			if err := json.Unmarshal(e.Data, &d.msg); err != nil {
				t.Errorf("publication %q: %v", e.Data, err)
			}
			select {
			case m.inbox <- d:
			default: // Nothing reads this member's inbox any more.
			}
		})
	})
	if err != nil {
		t.Fatalf("%s join %s: %v", name, channel, err)
	}
	return m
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

func (m *member) rpc(ctx context.Context, t *testing.T, method string, request, response any) {
	t.Helper()
	data, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	result, err := m.client.RPC(ctx, method, data)
	if err != nil {
		t.Fatalf("%s %s: %v", m.name, method, err)
	}
	if err := json.Unmarshal(result.Data, response); err != nil {
		t.Fatalf("%s %s reply %q: %v", m.name, method, result.Data, err)
	}
}

func (m *member) send(ctx context.Context, t *testing.T, text string) chat.Message {
	t.Helper()
	var msg chat.Message
	m.rpc(ctx, t, "chat:send", map[string]string{"channel": m.channel, "text": text}, &msg)
	return msg
}

func (m *member) history(ctx context.Context, t *testing.T) []chat.Message {
	t.Helper()
	var response struct {
		Messages []chat.Message `json:"messages"`
	}
	m.rpc(ctx, t, "chat:history", map[string]string{"channel": m.channel}, &response)
	return response.Messages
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

// startStack runs nats-server, the chat service and two gateways, and returns
// the gateways' WebSocket URLs.
func startStack(ctx context.Context, t *testing.T) []string {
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
	service, err := chat.New(ctx, nc)
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", serviceAddr)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: service.Handler(), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	var gateways []string
	for _, addr := range ports[2:] {
		start(t, centrifugoBin, []string{
			"CENTRIFUGO_HTTP_SERVER_PORT=" + port(addr),
			"CENTRIFUGO_CLIENT_PROXY_CONNECT_ENDPOINT=http://" + serviceAddr + "/centrifugo/connect",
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
		gateways = append(gateways, "ws://"+addr+"/connection/websocket")
	}
	return gateways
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
