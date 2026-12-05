// The directory page: the channels that are live now, with their approximate viewer counts. It
// asks the control plane again every 2 s; see control/README.md.

import { element } from "./dom.ts";

interface Channel {
  name: string;
  broadcast: string;
  viewers: number;
}

const refreshMs = 2000;

const status = element("status");
const list = element<HTMLUListElement>("channels");

let shown = "";

/** Redraws the list only when it changed, so a link being clicked or focused stays put. */
function show(channels: Channel[], message: string): void {
  if (status.textContent !== message) status.textContent = message;
  const next = JSON.stringify(channels);
  if (next === shown) return;
  shown = next;
  list.replaceChildren(...channels.map(item));
}

function item({ name, broadcast, viewers }: Channel): HTMLLIElement {
  const link = document.createElement("a");
  link.href = `/?broadcast=${encodeURIComponent(broadcast)}`;
  link.textContent = name;
  const live = document.createElement("span");
  live.className = "live";
  live.textContent = "live";
  const count = document.createElement("span");
  count.textContent = `${viewers} ${viewers === 1 ? "viewer" : "viewers"}`;
  const row = document.createElement("li");
  row.append(link, " ", live, " ", count);
  return row;
}

async function refresh(): Promise<void> {
  try {
    const response = await fetch("/api/directory", { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`${response.status}`);
    const { channels } = (await response.json()) as { channels: Channel[] };
    show(channels, channels.length ? `${channels.length} live now` : "no one is live right now");
  } catch {
    // An old list could show a stream that has ended.
    show([], "cannot load the directory; trying again");
  }
  setTimeout(refresh, refreshMs);
}

void refresh();
