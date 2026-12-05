// The player's own interface. It knows nothing about any protocol: an engine
// does the playing, so MoQ, LL-HLS and WebRTC engines can share it.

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

export interface PlayerEvents {
  tier: Tier;
  rung: Rung;
  latency: Latency;
  error: PlayerError;
}

export type Emit = <E extends keyof PlayerEvents>(type: E, value: PlayerEvents[E]) => void;

/** Where to reach the relay, and for how long. */
export interface RelayGrant {
  /** The relay URL, carrying any token as its `jwt` query parameter. */
  url: string;
  /** How long the token lasts from when it was fetched, in milliseconds. Unset: forever. */
  ttlMs?: number;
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
  /** Default false. Browsers play no sound until the viewer has interacted with the page. */
  muted?: boolean;
  /** 0 to 1, default 1. */
  volume?: number;
}

/** What an engine is started with. */
export interface EngineOptions {
  /** Called at start and whenever the engine needs a new token. */
  relay: () => Promise<RelayGrant>;
  broadcast: string;
  muted: boolean;
  volume: number;
}

/** One way of playing a broadcast. It starts playing as soon as it is created. */
export interface Engine {
  readonly tier: Tier;
  setPaused(paused: boolean): void;
  setAudio(muted: boolean, volume: number): void;
  /** The capture wall-clock time of the frame on screen, in Unix milliseconds. */
  wallClock(): number | undefined;
  /** Stops playing and removes what the engine added to the container. */
  close(): void;
}

/** Creates an engine that renders into `container` and reports through `emit`. */
export type EngineFactory = (container: HTMLElement, options: EngineOptions, emit: Emit) => Engine;

type Listeners = { [E in keyof PlayerEvents]: Set<(value: PlayerEvents[E]) => void> };

export class Player {
  readonly #engine: Engine;
  readonly #listeners: Listeners = {
    tier: new Set(),
    rung: new Set(),
    latency: new Set(),
    error: new Set(),
  };
  readonly #latest: Partial<PlayerEvents> = {};
  #paused = false;
  #muted: boolean;
  #volume: number;
  #closed = false;

  constructor(createEngine: EngineFactory, container: HTMLElement, options: PlayerOptions) {
    this.#muted = options.muted ?? false;
    this.#volume = clampVolume(options.volume ?? 1);
    const { session, relayUrl, broadcast } = options;
    if (!session && !relayUrl) throw new Error("player needs relayUrl or session");
    const relay = session ?? (async () => ({ url: relayUrl as string }));
    this.#engine = createEngine(
      container,
      { relay, broadcast, muted: this.#muted, volume: this.#volume },
      (type, value) => this.#emit(type, value),
    );
    this.#emit("tier", this.#engine.tier);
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
    return this.#engine.tier;
  }

  /** The video rendition on screen, or the one selected before the first picture. */
  get rung(): Rung | undefined {
    return this.#latest.rung;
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
    const ms = this.#closed ? undefined : this.#engine.wallClock();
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
    if (!this.#closed) this.#engine.setAudio(this.#muted, this.#volume);
  }

  get volume(): number {
    return this.#volume;
  }

  /** 0 to 1; values outside are clamped. Does not change `muted`. */
  set volume(volume: number) {
    this.#volume = clampVolume(volume);
    if (!this.#closed) this.#engine.setAudio(this.#muted, this.#volume);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const listeners of Object.values(this.#listeners)) listeners.clear();
    this.#engine.close();
  }

  #setPaused(paused: boolean): void {
    if (this.#closed || paused === this.#paused) return;
    this.#paused = paused;
    this.#engine.setPaused(paused);
  }

  #emit<E extends keyof PlayerEvents>(type: E, value: PlayerEvents[E]): void {
    if (this.#closed) return;
    this.#latest[type] = value;
    for (const listener of this.#listeners[type]) listener(value);
  }
}

function clampVolume(volume: number): number {
  return Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
}
