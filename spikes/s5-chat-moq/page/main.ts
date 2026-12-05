// Spike S5 viewer: reads one chat over the Centrifugo WebSocket and over MoQ in
// the same page, optionally while playing the video on the same MoQ session.
// measure.mjs and deletes.mjs drive it and read window.__s5.
//
// Query: relay, ws          URLs
//        layouts=log,window MoQ chat tracks to read (log, loglow, window, state, statenow,
//                           or logdefault: log on the default subscription)
//        video=1            also play s1.hang and read its frame clock
//        paths=ws,moq       which paths to open (default both)
import * as Json from "@moq/json";
import * as Moq from "@moq/net";
import * as Watch from "@moq/watch";
import { Centrifuge } from "centrifuge";

interface Message {
  id: string;
  text: string;
  received_at_ms: number;
}
type ChatRecord = Message | { delete: string };

const query = new URLSearchParams(location.search);
const layouts = (query.get("layouts") ?? "log").split(",").filter(Boolean);
const paths = (query.get("paths") ?? "ws,moq").split(",");
/** Above video (60) and below audio (80) on hang's scale, unless the track asks otherwise. */
const PRIORITY: Record<string, number> = { loglow: 10 };
/**
 * How late a log record may be and still be delivered: each is its own group, and
 * the default of zero drops one as soon as a newer one overtakes it. Window and
 * snapshot groups restate what came before, so they take the newest group only.
 */
const LOG_MAX_AGE = Moq.Time.Milli(30_000);
const HISTORY = 50;

interface Path_ {
  /** Message id to the time it first arrived, Unix ms. */
  arrived: Record<string, number>;
  /** Id to message, minus what moderators deleted: what the viewer would show. */
  shown: Map<string, Message>;
  /** Deleted ids. A delete record can arrive before the message it deletes. */
  deleted: Set<string>;
  /** performance.now() when HISTORY messages were first on hand. */
  historyAt?: number;
  error?: string;
}

const started = performance.now();
const state = {
  paths: {} as Record<string, Path_>,
  receivedAt: {} as Record<string, number>,
  /** Each change of the video frame on screen: [time shown, time captured], Unix ms. */
  frames: [] as [number, number][],
  sessionAt: undefined as number | undefined,
  broadcastAt: undefined as number | undefined,
  wsConnectedAt: undefined as number | undefined,
  started,
  shown: (name: string) => [...(state.paths[name]?.shown.values() ?? [])].map((m) => m.text),
  history: (name: string) => state.paths[name]?.historyAt,
  broadcast: undefined as Moq.Broadcast.Consumer | undefined,
  /**
   * Every frame a new subscriber can still get from a track when it asks for all
   * retained groups, as text: what the relay and publisher would hand anyone.
   */
  raw: async (name: string, forMs: number) => {
    const track = state.broadcast?.track(name).subscribe({ maxAge: Moq.Time.Milli(600_000) });
    if (!track) throw new Error("no broadcast");
    const frames: string[] = [];
    setTimeout(() => track.close(), forMs);
    for (;;) {
      const group = await track.recvGroup().catch(() => undefined);
      if (!group) return frames;
      void (async () => {
        for (;;) {
          const frame = await group.readFrame();
          if (!frame) return;
          frames.push(new TextDecoder().decode(frame.payload));
        }
      })().catch(() => {});
    }
  },
};
Object.assign(window, { __s5: state });

function path(name: string): Path_ {
  state.paths[name] ??= { arrived: {}, shown: new Map(), deleted: new Set() };
  return state.paths[name];
}

function take(name: string, record: ChatRecord) {
  const into = path(name);
  if ("delete" in record) {
    into.deleted.add(record.delete);
    into.shown.delete(record.delete);
    return;
  }
  into.arrived[record.id] ??= Date.now();
  state.receivedAt[record.id] = record.received_at_ms;
  if (!into.deleted.has(record.id)) into.shown.set(record.id, record);
  if (into.shown.size >= HISTORY) into.historyAt ??= performance.now();
}

function fail(name: string) {
  return (error: unknown) => {
    path(name).error = String(error);
    console.error(name, error);
  };
}

if (paths.includes("ws")) {
  const client = new Centrifuge(query.get("ws") ?? "", { data: { name: "viewer" } });
  const sub = client.newSubscription("chat:test.hang");
  path("ws");
  client.on("connected", () => {
    state.wsConnectedAt ??= performance.now();
  });
  sub.on("publication", (event) => take("ws", event.data));
  sub.on("subscribed", async () => {
    const { data } = await client.rpc("chat:history", { channel: "chat:test.hang" });
    // History is not an arrival: it must not count as a live delivery time.
    for (const message of data.messages as Message[]) take("ws", message);
  });
  sub.subscribe();
  client.connect();
}

/** One group per record, read in arrival order, so no record waits for an earlier one. */
async function readLog(name: string, track: Moq.Track.Subscriber) {
  for (;;) {
    const group = await track.recvGroup();
    if (!group) return;
    void group.readJson().then((record) => take(name, record as ChatRecord), fail(name));
  }
}

async function readWindow(name: string, track: Moq.Track.Subscriber) {
  const held = new Map<number, ChatRecord>();
  for await (const event of new Json.Window.Consumer<ChatRecord>({ track })) {
    if ("push" in event) {
      held.set(event.push.index, event.push.value);
      take(name, event.push.value);
    } else if ("pop" in event) {
      for (let i = event.pop.start; i < event.pop.end; i++) {
        const record = held.get(i);
        if (record && !("delete" in record)) path(name).shown.delete(record.id);
        held.delete(i);
      }
    }
  }
}

async function readState(name: string, track: Moq.Track.Subscriber) {
  type State = { records: Record<string, Message> };
  for await (const value of new Json.Snapshot.Consumer<State>({ track })) {
    const into = path(name);
    for (const id of [...into.shown.keys()]) if (!(id in value.records)) into.shown.delete(id);
    // Object order is not message order; the display order is receive time.
    const records = Object.values(value.records).sort(
      (a, b) => a.received_at_ms - b.received_at_ms,
    );
    for (const message of records) take(name, message);
  }
}

const relay = query.get("relay");
const video = query.get("video") === "1";
if (relay && (paths.includes("moq") || video)) {
  const { Effect, Signal } = Watch.Signals;
  const connection = new Watch.Net.Connection({ url: new URL(relay), enabled: true });

  if (video) {
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    document.body.append(canvas);
    new Watch.Player({
      origin: connection.origin,
      probe: connection.probe,
      name: Watch.Net.Path.from("s1.hang"),
      canvas,
      muted: new Signal(true),
      visible: new Signal<Watch.Video.Visible>("always"),
    });
    sampleFrames(canvas);
  }

  const effect = new Effect();
  effect.run((effect) => {
    if (effect.get(connection.status) === "connected") state.sessionAt ??= performance.now();
  });
  let subscribed = false;
  effect.run((effect) => {
    if (!paths.includes("moq")) return;
    const origin = effect.get(connection.origin);
    if (!origin) return;
    const request = origin.request(Moq.Path.from("s5.chat"), { announced: true });
    effect.cleanup(() => request.close());
    effect.run((effect) => {
      const broadcast = effect.get(request.active);
      if (!broadcast || subscribed) return;
      subscribed = true;
      state.broadcast = broadcast;
      state.broadcastAt = performance.now();
      for (const layout of layouts) {
        const track = broadcast.track(layout === "logdefault" ? "log" : layout).subscribe({
          priority: PRIORITY[layout] ?? 70,
          maxAge: layout === "log" || layout === "loglow" ? LOG_MAX_AGE : Moq.Time.Milli(0),
        });
        const read =
          layout === "window" ? readWindow : layout.startsWith("state") ? readState : readLog;
        void read(layout, track).catch(fail(layout));
      }
    });
  });
}

/** Reads the clock publish-barcode.sh draws into the video (spike S1 part 3). */
function sampleFrames(canvas: HTMLCanvasElement) {
  const surface = new OffscreenCanvas(1280, 1).getContext("2d", { willReadFrequently: true });
  if (!surface) throw new Error("no 2d context");
  const decode = () => {
    if (canvas.width !== 1280 || canvas.height !== 720) return null;
    surface.drawImage(canvas, 0, 700, 1280, 1, 0, 0, 1280, 1);
    const row = surface.getImageData(0, 0, 1280, 1).data;
    let word = 0;
    for (let i = 0; i < 32; i++) {
      const green = row[(i * 40 + 20) * 4 + 1];
      if (green > 80 && green < 175) return null;
      if (green >= 175) word = (word | (1 << i)) >>> 0;
    }
    const value = word & 0xffffff;
    const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
    return check === word >>> 24 ? value : null;
  };
  let last: number | undefined;
  const read = () => {
    const wall = Date.now();
    const value = decode();
    if (value === null || value === last) return;
    const latency = ((wall % 16777216) - value + 16777216) % 16777216;
    if (latency > 60_000) return;
    last = value;
    state.frames.push([wall, wall - latency]);
  };
  // A message posted from the animation frame runs after the player has painted.
  const channel = new MessageChannel();
  channel.port1.onmessage = read;
  const tick = () => {
    channel.port2.postMessage(null);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
