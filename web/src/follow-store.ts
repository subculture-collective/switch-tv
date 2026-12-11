// The one place the page learns whom the viewer follows, shared by the Follow buttons, the sidebar,
// the following page and the bell. It asks GET /api/follows every 10 s while something shows it,
// so no card or button asks for itself. Changes show at once and are sent in order; a refusal puts
// the list back and leaves a message. No React here: components/useFollows.ts connects it.

import {
  type Followed,
  followedOf,
  isFollowing,
  parsePending,
  type Seed,
  withFollow,
  withoutFollow,
} from "./follows.ts";
import { sessionKey, withRead } from "./notifications.ts";
import { sessionChanged } from "./viewer.ts";

const refreshMs = 10_000;
/** How long Undo stays after an unfollow. */
export const undoMs = 6000;
export const pendingKey = "zaal-follow-pending";
export const readKey = "zaal-notifications-read";

export interface State {
  /** "loading" until the first list arrives, and while the control plane cannot be reached. */
  status: "loading" | "signedOut" | "ready";
  channels: Followed[];
  /** Why the last change was refused; empty when it was not. */
  message: string;
  /** The notifications the viewer has read: `sessionKey`s, kept in this browser. */
  read: string[];
  /** The channel just unfollowed, until `until` (milliseconds since the epoch). */
  undo?: { channel: Followed; until: number };
}

export interface Deps {
  fetch: typeof fetch;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  now: () => number;
  /** Where the viewer is: path and query. */
  here: () => string;
  origin: string;
  /** Leaves for another page. */
  go: (path: string) => void;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : "cannot reach the server";
}

export function createFollowStore(deps: Deps) {
  function storedRead(): string[] {
    try {
      const value: unknown = JSON.parse(deps.storage?.getItem(readKey) ?? "[]");
      return Array.isArray(value) ? value.filter((key) => typeof key === "string") : [];
    } catch {
      return [];
    }
  }

  let state: State = { status: "loading", channels: [], message: "", read: storedRead() };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Only the newest loop goes on; one that a restart overtook while it waited stops.
  let newest = 0;
  // Local changes so far, and those not yet answered: a list asked for before a change, or
  // answered while one is on its way, would put the old state back.
  let changes = 0;
  let inflight = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const set = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const change = (to: (channels: Followed[]) => Followed[]) => {
    changes++;
    set({ channels: to(state.channels) });
  };

  /** PUT follows, or sets `notify` when given; DELETE unfollows. */
  async function send(
    method: "PUT" | "DELETE",
    broadcast: string,
    notify?: boolean,
  ): Promise<void> {
    const channel = broadcast.replace(/\.hang$/, "");
    const response = await deps.fetch(`/api/channels/${encodeURIComponent(channel)}/follow`, {
      method,
      ...(notify === undefined
        ? {}
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ notify }),
          }),
    });
    if (response.ok) return;
    if (response.status === 401) set({ status: "signedOut", channels: [] });
    const reply = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(reply.error ?? `${response.status} ${response.statusText}`);
  }

  /** Runs a change after the ones before it, then reads the list again once none is left. */
  function run(task: () => Promise<void>): Promise<void> {
    inflight++;
    const done = queue.then(task).finally(() => {
      inflight--;
      if (inflight === 0) void refresh();
    });
    queue = done.catch(() => undefined);
    return done;
  }

  async function refresh(): Promise<void> {
    const asked = changes;
    try {
      const response = await deps.fetch("/api/follows", { signal: AbortSignal.timeout(5000) });
      if (response.status === 401) {
        set({ status: "signedOut", channels: [] });
        return;
      }
      if (!response.ok) throw new Error(`${response.status}`);
      const { channels } = (await response.json()) as { channels: Followed[] };
      if (asked !== changes || inflight > 0) return;
      set({ status: "ready", channels });
      applyPending();
    } catch {
      // What is shown stays, and the next round asks again.
    }
  }

  async function loop(): Promise<void> {
    const mine = ++newest;
    await refresh();
    if (mine !== newest || listeners.size === 0 || state.status === "signedOut") return;
    timer = setTimeout(loop, refreshMs);
  }

  /** Calls `listener` after each change; the list is asked for while anyone listens. */
  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    if (listeners.size === 1) void loop();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) clearTimeout(timer);
    };
  }

  /** Asks again at once, as after a sign-in or sign-out. */
  function restart(): void {
    if (listeners.size === 0) return;
    clearTimeout(timer);
    void loop();
  }

  function remember(seed: Seed): void {
    try {
      deps.storage?.setItem(
        pendingKey,
        JSON.stringify({
          broadcast: seed.broadcast,
          name: seed.name,
          path: deps.here(),
          at: deps.now(),
        }),
      );
    } catch {
      // The click is lost; the viewer clicks Follow again after signing in.
    }
  }

  function pending() {
    try {
      return parsePending(deps.storage?.getItem(pendingKey) ?? null, deps.now(), deps.origin);
    } catch {
      return undefined;
    }
  }

  /** Where to send the viewer after signing in, if they clicked Follow first. */
  function pendingPath(): string | undefined {
    return pending()?.path;
  }

  /** Follows the channel clicked before signing in, once the viewer is back on that page. */
  function applyPending(): void {
    const click = pending();
    if (click?.path !== deps.here()) {
      // Whole and recent, it waits for its page; otherwise it goes.
      if (!click) deps.storage?.removeItem(pendingKey);
      return;
    }
    deps.storage?.removeItem(pendingKey);
    void follow(click);
  }

  /** Marks notifications read, at once and for the next visit. */
  function markRead(keys: string[]): void {
    const read = withRead(state.read, keys);
    if (read.length === state.read.length && read.every((key, i) => key === state.read[i])) return;
    set({ read });
    try {
      deps.storage?.setItem(readKey, JSON.stringify(read));
    } catch {
      // Read for this page only.
    }
  }

  /** Follows at once on screen; signed out, takes the viewer to sign in and follows after. */
  function follow(seed: Seed): Promise<void> {
    if (state.status === "signedOut") {
      remember(seed);
      deps.go("/account.html");
      return Promise.resolve();
    }
    if (state.status !== "ready" || isFollowing(state.channels, seed.broadcast)) {
      return Promise.resolve();
    }
    const entry = followedOf(seed);
    // Someone who follows a channel that is live has seen it is.
    if (entry.live && entry.started_at) markRead([sessionKey(entry)]);
    change((channels) => withFollow(channels, entry));
    set({ message: "", undo: undefined });
    return run(async () => {
      try {
        // Undo brings back a channel the viewer had silenced as it was.
        await send("PUT", entry.broadcast, entry.notify ? undefined : false);
      } catch (error) {
        change((channels) => withoutFollow(channels, entry.broadcast));
        set({ message: `Could not follow ${entry.name}: ${reasonOf(error)}` });
      }
    });
  }

  /** Unfollows at once, asking nothing, and offers Undo for a few seconds. */
  function unfollow(broadcast: string): Promise<void> {
    const entry = state.channels.find((channel) => channel.broadcast === broadcast);
    if (state.status !== "ready" || !entry) return Promise.resolve();
    change((channels) => withoutFollow(channels, broadcast));
    set({ message: "", undo: { channel: entry, until: deps.now() + undoMs } });
    return run(async () => {
      try {
        await send("DELETE", broadcast);
      } catch (error) {
        change((channels) => withFollow(channels, entry));
        set({ undo: undefined, message: `Could not unfollow ${entry.name}: ${reasonOf(error)}` });
      }
    });
  }

  /** Chooses whether the bell announces the channel: at once, and back with a message if refused. */
  function setNotify(broadcast: string, notify: boolean): Promise<void> {
    const entry = state.channels.find((channel) => channel.broadcast === broadcast);
    if (state.status !== "ready" || !entry || entry.notify === notify) return Promise.resolve();
    const to = (value: boolean) => (channels: Followed[]) =>
      channels.map((channel) =>
        channel.broadcast === broadcast ? { ...channel, notify: value } : channel,
      );
    change(to(notify));
    set({ message: "" });
    return run(async () => {
      try {
        await send("PUT", broadcast, notify);
      } catch (error) {
        change(to(entry.notify));
        set({ message: `Could not change notifications for ${entry.name}: ${reasonOf(error)}` });
      }
    });
  }

  /** Follows the channel just unfollowed, if Undo has not run out. */
  function undo(): Promise<void> {
    const last = state.undo;
    set({ undo: undefined });
    if (!last || deps.now() > last.until) return Promise.resolve();
    return follow(last.channel);
  }

  return {
    getState: () => state,
    subscribe,
    restart,
    refresh,
    follow,
    unfollow,
    undo,
    setNotify,
    markRead,
    pendingPath,
    /** Clears the message and Undo, which have been seen. */
    dismiss: () => set({ message: "", undo: undefined }),
  };
}

export type FollowStore = ReturnType<typeof createFollowStore>;

let shared: FollowStore | undefined;

/** The page's store, made on first use. */
export function followStore(): FollowStore {
  if (!shared) {
    let storage: Deps["storage"];
    try {
      storage = localStorage;
    } catch {
      // Blocked storage: a click before signing in is not kept.
    }
    shared = createFollowStore({
      fetch: (input, init) => fetch(input, init),
      storage,
      now: Date.now,
      here: () => location.pathname + location.search,
      origin: location.origin,
      go: (path) => location.assign(path),
    });
    addEventListener(sessionChanged, () => shared?.restart());
  }
  return shared;
}
