// The player's own interface. It knows nothing about any protocol: an engine
// does the playing, so MoQ, LL-HLS and WebRTC (the Stage room) engines share it.

/** Delivery tier, as in section 2 of docs/architecture-plan.md. */
export type Tier = "stage" | "live" | "fallback";

/** A video rendition. Size and bitrate are whatever the stream declares. */
export interface Rung {
  id: string;
  width?: number;
  height?: number;
  /** Bits per second. */
  bitrate?: number;
}

export interface Latency {
  /** How far the picture on screen trails the live edge, in milliseconds. */
  ms: number;
  /** The delay the engine is aiming for, in milliseconds. */
  targetMs: number;
}

export interface PlayerError {
  /** `unsupported`: this browser cannot play the stream. `connection`: the session failed. */
  code: "unsupported" | "connection";
  message: string;
  /** Playback will not recover on its own. */
  fatal: boolean;
}

/**
 * Why the player is on its tier:
 * - `start`: MoQ, the default.
 * - `unsupported`: the browser has no WebTransport or no VideoDecoder, or can decode none of
 *   the MoQ renditions.
 * - `timeout`: MoQ showed no picture within 1.5 s of the start.
 * - `error`: the MoQ session failed and will not recover on its own.
 * - `stalls`: the MoQ picture stalled three times within 30 s, or for 2 s at once.
 * - `retry`: back on MoQ after a fallback.
 * - `seat`: in the front row, watching the Stage room directly.
 * - `left`: back on MoQ (or LL-HLS without WebTransport) after the front row: the viewer
 *   left, the room dropped them, or the seat lapsed.
 */
export type TierReason =
  | "start"
  | "unsupported"
  | "timeout"
  | "error"
  | "stalls"
  | "retry"
  | "seat"
  | "left";

export interface TierChange {
  tier: Tier;
  reason: TierReason;
}

/** How long something took, in milliseconds. */
export interface Duration {
  ms: number;
}

/** Whether the player can join the front row now. */
export interface FrontRowOffer {
  available: boolean;
}

export interface PlayerEvents {
  tier: TierChange;
  /** Whether the stream's Stage room is live with a seat free; see `joinFrontRow`. */
  frontRow: FrontRowOffer;
  rung: Rung;
  rungs: Rung[];
  latency: Latency;
  error: PlayerError;
  /** From the start until the first picture moves. */
  startup: Duration;
  /** A picture that stalled while it should have played moves again, after this long. */
  rebuffer: Duration;
}

/** The events an engine reports; the player reports the rest itself. */
export type EngineEvents = Omit<PlayerEvents, "tier" | "frontRow" | "startup" | "rebuffer">;

export type Emit = <E extends keyof EngineEvents>(type: E, value: EngineEvents[E]) => void;

/** Where to reach the relay, and for how long. */
export interface RelayGrant {
  /** The relay URL, carrying any token as its `jwt` query parameter. */
  url: string;
  /** How long the token lasts from when it was fetched, in milliseconds. Unset: forever. */
  ttlMs?: number;
  /** The broadcast's LL-HLS playlist, for the fallback tier. */
  hlsUrl?: string;
}

/** A seat in the front row: a place in the stream's Stage room that only watches. */
export interface StageSeat {
  /** LiveKit's signalling URL. */
  url: string;
  /** Joins the room as a hidden subscriber. */
  token: string;
  /** Gives the seat back. */
  release(): void;
}

/** The front-row seats of one stream, as the control plane hands them out. */
export interface FrontRow {
  /** Whether the stream's Stage room is live with a seat free. */
  available(): Promise<boolean>;
  /**
   * Takes a seat, or throws with the reason, such as a full front row. `lost` is called if
   * the seat lapses while held.
   */
  take(lost: () => void): Promise<StageSeat>;
}

export interface PlayerOptions {
  /** A relay that needs no token. Give this or `session`. */
  relayUrl?: string;
  /**
   * Fetches the relay URL with a fresh token, for a relay that needs one. The player calls it
   * at start and again before each token expires, and switches to the new token without
   * stopping the picture.
   */
  session?: () => Promise<RelayGrant>;
  /** Broadcast name on the relay, for example `test.hang`. */
  broadcast: string;
  /**
   * The broadcast's LL-HLS playlist, for the fallback tier. Unset: the one `session` returns.
   * With neither, the player stays on MoQ.
   */
  hlsUrl?: string;
  /** Default false. Browsers play no sound until the viewer has interacted with the page. */
  muted?: boolean;
  /** 0 to 1, default 1. */
  volume?: number;
  /** Seats in the stream's Stage room. Unset: no front row. */
  frontRow?: FrontRow;
}

/** What an engine is started with. */
export interface EngineOptions {
  /** Called at start and whenever the engine needs a new token. */
  relay: () => Promise<RelayGrant>;
  /** The LL-HLS playlist URL. */
  hls: () => Promise<string>;
  broadcast: string;
  muted: boolean;
  volume: number;
  /**
   * The engine calls this with `playing` when a picture first moves and when it moves again
   * after a stall, and with `stalled` when it stops moving while it should be playing.
   */
  playback: (state: "playing" | "stalled") => void;
  /** The stage engine's seat. */
  seat?: StageSeat;
}

/** One way of playing a broadcast. It starts playing as soon as it is created. */
export interface Engine {
  readonly tier: Tier;
  setPaused(paused: boolean): void;
  setAudio(muted: boolean, volume: number): void;
  setRung(rung: Rung | undefined): void;
  setPlaybackRate(rate: number): void;
  /** The capture wall-clock time of the frame on screen, in Unix milliseconds. */
  wallClock(): number | undefined;
  /** Stops playing and removes what the engine added to the container. */
  close(): void;
}

/** Creates an engine that renders into `container` and reports through `emit`. */
export type EngineFactory = (container: HTMLElement, options: EngineOptions, emit: Emit) => Engine;

/** The engines a player chooses between. */
export interface Engines {
  live: EngineFactory;
  fallback: EngineFactory;
  /** Whether this browser can play the live tier. */
  liveSupported: () => boolean;
  /** Watches the stream's Stage room, for the front row. */
  stage?: EngineFactory;
}

const START_TIMEOUT_MS = 1_500;
const STALLS = 3;
const STALL_WINDOW_MS = 30_000;
const LONG_STALL_MS = 2_000;
// How long an engine started behind the one on screen may take to show a picture.
const TRIAL_TIMEOUT_MS = 10_000;
const RETRY_FIRST_MS = 10_000;
const RETRY_MAX_MS = 300_000;
// How often to ask whether the front row has a seat free.
const FRONT_ROW_POLL_MS = 5_000;
// An engine started behind the one on screen: playing, silent and invisible.
const HIDDEN = "position: absolute; inset: 0; opacity: 0; pointer-events: none";

interface Slot {
  engine: Engine;
  layer: HTMLElement;
  /** Why it was started; reported when it reaches the screen. */
  reason: TierReason;
  /** The front-row seat it holds, given back when it is shut. */
  seat?: StageSeat;
}

type Listeners = { [E in keyof PlayerEvents]: Set<(value: PlayerEvents[E]) => void> };

/**
 * Plays a broadcast on MoQ and falls back to LL-HLS when MoQ cannot play it, then tries
 * MoQ again later. With a front row, it can watch the stream's Stage room instead. See
 * README.md.
 */
export class Player {
  readonly #engines: Engines;
  readonly #stage: HTMLElement;
  readonly #relay: () => Promise<RelayGrant>;
  readonly #hls: () => Promise<string>;
  readonly #broadcast: string;
  /** The LL-HLS playlist, once known. Without one the player stays on MoQ. */
  #hlsUrl: string | undefined;
  readonly #listeners: Listeners = {
    tier: new Set(),
    frontRow: new Set(),
    rung: new Set(),
    rungs: new Set(),
    latency: new Set(),
    error: new Set(),
    startup: new Set(),
    rebuffer: new Set(),
  };
  readonly #latest: Partial<PlayerEvents> = {};
  #active: Slot;
  /** An engine started behind the active one, which takes over once it shows a picture. */
  #trial: Slot | undefined;
  #startTimer: ReturnType<typeof setTimeout> | undefined;
  #stallTimer: ReturnType<typeof setTimeout> | undefined;
  #trialTimer: ReturnType<typeof setTimeout> | undefined;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #frontRowTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #frontRow: FrontRow | undefined;
  /** Whether MoQ can play here, or the player starts on LL-HLS. */
  readonly #liveFirst: boolean;
  #stalls: number[] = [];
  #stalled = false;
  readonly #startedAt = Date.now();
  #started = false;
  /** When the picture on screen stalled; unset while it moves. */
  #stalledAt: number | undefined;
  #retries = 0;
  #paused = false;
  #muted: boolean;
  #volume: number;
  #closed = false;

  constructor(engines: Engines, container: HTMLElement, options: PlayerOptions) {
    this.#engines = engines;
    this.#muted = options.muted ?? false;
    this.#volume = clampVolume(options.volume ?? 1);
    const { session, relayUrl, broadcast } = options;
    if (!session && !relayUrl) throw new Error("player needs relayUrl or session");
    this.#broadcast = broadcast;
    const source: () => Promise<RelayGrant> =
      session ?? (async () => ({ url: relayUrl as string }));
    this.#hlsUrl = options.hlsUrl;
    this.#relay = async () => {
      const grant = await source();
      this.#hlsUrl = options.hlsUrl ?? grant.hlsUrl ?? this.#hlsUrl;
      return grant;
    };
    this.#hls = async () => {
      if (!this.#hlsUrl) await this.#relay();
      if (!this.#hlsUrl) throw new Error("no LL-HLS playlist for this broadcast");
      return this.#hlsUrl;
    };
    // A session may name a playlist; it is known once the first token arrives.
    const mayFallBack = Boolean(options.hlsUrl || session);
    this.#liveFirst = !mayFallBack || engines.liveSupported();
    this.#frontRow = engines.stage && options.frontRow;

    // Engines are layered here, so one can start behind another.
    this.#stage = document.createElement("div");
    this.#stage.style.position = "relative";
    container.append(this.#stage);

    if (this.#liveFirst) {
      this.#active = this.#open("live", "start", false);
      if (mayFallBack) this.#armStartTimer();
    } else {
      this.#active = this.#open("fallback", "unsupported", false);
    }
    this.#emit("tier", { tier: this.#active.engine.tier, reason: this.#active.reason });
    if (this.#frontRow) void this.#pollFrontRow();
  }

  /**
   * Listens for an event and returns a function that stops listening. A listener
   * added late is called at once with the event's latest value, if it has one.
   */
  on<E extends keyof PlayerEvents>(
    type: E,
    listener: (value: PlayerEvents[E]) => void,
  ): () => void {
    this.#listeners[type].add(listener);
    const latest = this.#latest[type];
    if (latest !== undefined) listener(latest);
    return () => this.#listeners[type].delete(listener);
  }

  get tier(): Tier {
    return this.#active.engine.tier;
  }

  /** The video rendition on screen, or the one selected before the first picture. */
  get rung(): Rung | undefined {
    return this.#latest.rung;
  }

  /** The renditions offered by the active tier. */
  get rungs(): Rung[] {
    return this.#latest.rungs ?? [];
  }

  /** The last latency reading. Readings stop while paused or off screen. */
  get latency(): Latency | undefined {
    return this.#latest.latency;
  }

  /**
   * When the frame on screen was captured, as ingest placed it on the broadcast's
   * clock. Undefined before the first picture and when the broadcast has no clock.
   */
  get wallClock(): Date | undefined {
    const ms = this.#closed ? undefined : this.#active.engine.wallClock();
    return ms === undefined ? undefined : new Date(ms);
  }

  get paused(): boolean {
    return this.#paused;
  }

  play(): void {
    this.#setPaused(false);
  }

  /** Holds the picture and silences the sound. `play` resumes at the live edge. */
  pause(): void {
    this.#setPaused(true);
  }

  get muted(): boolean {
    return this.#muted;
  }

  set muted(muted: boolean) {
    this.#muted = muted;
    if (!this.#closed) this.#active.engine.setAudio(this.#muted, this.#volume);
  }

  get volume(): number {
    return this.#volume;
  }

  /** 0 to 1; values outside are clamped. Does not change `muted`. */
  set volume(volume: number) {
    this.#volume = clampVolume(volume);
    if (!this.#closed) this.#active.engine.setAudio(this.#muted, this.#volume);
  }

  /** Pins the active tier to one rendition, or restores its automatic choice. */
  setRung(rung: Rung | undefined): void {
    if (!this.#closed) this.#active.engine.setRung(rung);
  }

  /** Changes playback speed. Live engines restore their normal hold when needed. */
  setPlaybackRate(rate: number): void {
    if (!this.#closed) this.#active.engine.setPlaybackRate(rate);
  }

  /**
   * Takes a front-row seat and watches the Stage room from it: the room plays silently
   * behind the picture on screen and takes over once it shows one. Throws when there is no
   * front row or no seat. If the room shows no picture within 10 s, the seat is given back
   * and the player stays where it was.
   */
  async joinFrontRow(): Promise<void> {
    const frontRow = this.#frontRow;
    if (!frontRow) throw new Error("this player has no front row");
    if (this.#closed || this.#onStage()) return;
    let slot: Slot | undefined;
    let lost = false;
    const seat = await frontRow.take(() => {
      lost = true;
      if (slot) this.#seatLost(slot);
    });
    if (this.#closed || lost || this.#onStage()) {
      seat.release();
      return;
    }
    clearTimeout(this.#frontRowTimer);
    this.#emit("frontRow", { available: false });
    if (this.#trial) this.#endTrial();
    slot = this.#open("stage", "seat", true, seat);
    this.#trial = slot;
    this.#trialTimer = setTimeout(() => this.#endTrial(), TRIAL_TIMEOUT_MS);
  }

  /** Whether the Stage room is on screen or starting behind it. */
  #onStage(): boolean {
    return this.tier === "stage" || this.#trial?.engine.tier === "stage";
  }

  /** Leaves the front row for MoQ, or LL-HLS where MoQ cannot play. */
  leaveFrontRow(): void {
    if (this.#closed) return;
    if (this.#trial?.engine.tier === "stage") this.#endTrial();
    else if (this.tier === "stage") this.#leaveStage();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const listeners of Object.values(this.#listeners)) listeners.clear();
    for (const timer of [
      this.#startTimer,
      this.#stallTimer,
      this.#trialTimer,
      this.#retryTimer,
      this.#frontRowTimer,
    ]) {
      clearTimeout(timer);
    }
    if (this.#trial) shut(this.#trial);
    shut(this.#active);
    this.#stage.remove();
  }

  #setPaused(paused: boolean): void {
    if (this.#closed || paused === this.#paused) return;
    this.#paused = paused;
    this.#active.engine.setPaused(paused);
  }

  /** Starts an engine in a layer of its own; a hidden one plays silently behind the active one. */
  #open(tier: Tier, reason: TierReason, hidden: boolean, seat?: StageSeat): Slot {
    const factory = this.#engines[tier];
    if (!factory) throw new Error(`no ${tier} engine`);
    const layer = document.createElement("div");
    if (hidden) layer.style.cssText = HIDDEN;
    this.#stage.append(layer);
    // Unset while the engine is created; what it reports in the meantime is dropped.
    let slot: Slot | undefined;
    const engine = factory(
      layer,
      {
        relay: this.#relay,
        hls: this.#hls,
        broadcast: this.#broadcast,
        muted: hidden || this.#muted,
        volume: this.#volume,
        playback: (state) => slot && this.#playback(slot, state),
        ...(seat && { seat }),
      },
      (type, value) => slot && this.#fromEngine(slot, type, value),
    );
    slot = { engine, layer, reason, seat };
    if (this.#paused && !hidden) slot.engine.setPaused(true);
    return slot;
  }

  #fromEngine<E extends keyof EngineEvents>(slot: Slot, type: E, value: EngineEvents[E]): void {
    const fatal = type === "error" && (value as PlayerError).fatal;
    if (slot === this.#trial) {
      if (fatal) this.#endTrial();
      return;
    }
    if (this.#closed || slot !== this.#active) return;
    if (fatal && slot.engine.tier === "stage") {
      this.#leaveStage();
      return;
    }
    if (fatal && slot.engine.tier === "live" && this.#hlsUrl) {
      this.#fallBack((value as PlayerError).code === "unsupported" ? "unsupported" : "error");
      return;
    }
    this.#emit(type, value as PlayerEvents[E]);
  }

  #playback(slot: Slot, state: "playing" | "stalled"): void {
    if (this.#closed) return;
    if (slot === this.#trial) {
      if (state === "playing") this.#promote();
      return;
    }
    if (slot !== this.#active) return;
    this.#onScreen(state);
    if (slot.engine.tier !== "live" || !this.#hlsUrl) return;
    clearTimeout(this.#startTimer);
    clearTimeout(this.#stallTimer);
    this.#stalled = state === "stalled";
    if (!this.#stalled) return;
    const now = Date.now();
    this.#stalls = [...this.#stalls.filter((at) => now - at < STALL_WINDOW_MS), now];
    if (this.#stalls.length >= STALLS) this.#startTrial("fallback", "stalls");
    else this.#stallTimer = setTimeout(() => this.#startTrial("fallback", "stalls"), LONG_STALL_MS);
  }

  /** Replaces MoQ with LL-HLS at once, for MoQ that has no picture to keep on screen. */
  #fallBack(reason: TierReason): void {
    clearTimeout(this.#startTimer);
    clearTimeout(this.#stallTimer);
    clearTimeout(this.#trialTimer);
    const trial = this.#trial;
    if (trial) shut(trial);
    this.#trial = undefined;
    shut(this.#active);
    this.#active = this.#open("fallback", reason, false);
    this.#emit("tier", { tier: "fallback", reason });
    if (reason !== "unsupported") this.#retryLater();
    if (trial?.engine.tier === "stage") void this.#pollFrontRow();
  }

  /** Starts MoQ in place of the Stage room at once, as at the start of playback. */
  #leaveStage(): void {
    clearTimeout(this.#stallTimer);
    shut(this.#active);
    this.#active = this.#liveFirst
      ? this.#open("live", "left", false)
      : this.#open("fallback", "left", false);
    this.#stalls = [];
    this.#stalled = false;
    this.#emit("tier", { tier: this.#active.engine.tier, reason: "left" });
    if (this.#liveFirst) this.#armStartTimer();
    void this.#pollFrontRow();
  }

  /** The seat of this slot lapsed, so it leaves the room. */
  #seatLost(slot: Slot): void {
    if (this.#closed) return;
    if (slot === this.#trial) this.#endTrial();
    else if (slot === this.#active) this.#leaveStage();
  }

  #armStartTimer(): void {
    this.#startTimer = setTimeout(() => {
      if (this.#hlsUrl) this.#fallBack("timeout");
    }, START_TIMEOUT_MS);
  }

  /** Asks now and every 5 s whether the front row has a seat free, until on stage. */
  async #pollFrontRow(): Promise<void> {
    clearTimeout(this.#frontRowTimer);
    const available = await (this.#frontRow as FrontRow).available().catch(() => false);
    if (this.#closed || this.#onStage()) return;
    if (this.#latest.frontRow?.available !== available) this.#emit("frontRow", { available });
    clearTimeout(this.#frontRowTimer);
    this.#frontRowTimer = setTimeout(() => this.#pollFrontRow(), FRONT_ROW_POLL_MS);
  }

  #startTrial(tier: "live" | "fallback", reason: TierReason): void {
    if (this.#closed || this.#trial) return;
    this.#trial = this.#open(tier, reason, true);
    this.#trialTimer = setTimeout(() => this.#endTrial(), TRIAL_TIMEOUT_MS);
  }

  /** Gives up on the trial engine, and keeps the active one. */
  #endTrial(): void {
    const trial = this.#trial;
    if (!trial) return;
    this.#trial = undefined;
    clearTimeout(this.#trialTimer);
    shut(trial);
    if (trial.engine.tier === "stage") {
      void this.#pollFrontRow();
    } else if (trial.engine.tier === "live") {
      this.#retryLater();
    } else {
      // LL-HLS did not play either. Count stalls from here.
      this.#stalls = [];
      if (this.#stalled) {
        this.#stallTimer = setTimeout(() => this.#startTrial("fallback", "stalls"), LONG_STALL_MS);
      }
    }
  }

  /** Puts the trial engine on screen in place of the active one. It started at a keyframe. */
  #promote(): void {
    const next = this.#trial as Slot;
    this.#trial = undefined;
    clearTimeout(this.#trialTimer);
    clearTimeout(this.#stallTimer);
    if (next.engine.tier === "stage") {
      // Neither a slow MoQ start nor a retry may replace the room.
      clearTimeout(this.#startTimer);
      clearTimeout(this.#retryTimer);
    }
    next.layer.style.cssText = "";
    next.engine.setAudio(this.#muted, this.#volume);
    if (this.#paused) next.engine.setPaused(true);
    shut(this.#active);
    this.#active = next;
    this.#stalls = [];
    this.#stalled = false;
    this.#emit("tier", { tier: next.engine.tier, reason: next.reason });
    this.#onScreen("playing");
    if (next.engine.tier === "fallback") this.#retryLater();
  }

  /** Reports the first picture, and how long each stall on screen lasted. */
  #onScreen(state: "playing" | "stalled"): void {
    const now = Date.now();
    if (state === "stalled") {
      if (this.#started && this.#stalledAt === undefined && !this.#paused) this.#stalledAt = now;
      return;
    }
    if (!this.#started) {
      this.#started = true;
      this.#emit("startup", { ms: now - this.#startedAt });
    } else if (this.#stalledAt !== undefined) {
      this.#emit("rebuffer", { ms: now - this.#stalledAt });
    }
    this.#stalledAt = undefined;
  }

  /** Tries MoQ again behind LL-HLS: after 10 s, then twice as long each time, up to 5 min. */
  #retryLater(): void {
    const delay = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** this.#retries++);
    const retry = () => {
      if (this.#closed) return;
      if (this.#paused) this.#retryTimer = setTimeout(retry, delay);
      else this.#startTrial("live", "retry");
    };
    clearTimeout(this.#retryTimer);
    this.#retryTimer = setTimeout(retry, delay);
  }

  #emit<E extends keyof PlayerEvents>(type: E, value: PlayerEvents[E]): void {
    if (this.#closed) return;
    this.#latest[type] = value;
    for (const listener of this.#listeners[type]) listener(value);
  }
}

function shut(slot: Slot): void {
  slot.engine.close();
  slot.layer.remove();
  slot.seat?.release();
}

function clampVolume(volume: number): number {
  return Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
}
