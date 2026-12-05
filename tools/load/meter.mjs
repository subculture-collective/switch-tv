// What the load test measures, from the events its viewers report. README.md
// defines each figure.

/** A jump forward in capture time larger than this is media the viewer never got. */
const SKIP_MS = 100;
/** A browser's picture standing still longer than this is a stall. */
export const FREEZE_MS = 500;

/** Counts of whole-millisecond samples, so millions of them stay small. */
export class Histogram {
  counts = new Map();
  size = 0;

  add(ms) {
    const bin = Math.round(ms);
    this.counts.set(bin, (this.counts.get(bin) ?? 0) + 1);
    this.size++;
  }

  /** The smallest sample at least a share `q` of them do not exceed, if there are any. */
  quantile(q) {
    let seen = 0;
    for (const [ms, count] of [...this.counts].sort((a, b) => a[0] - b[0])) {
      seen += count;
      if (seen >= q * this.size) return ms;
    }
    return undefined;
  }
}

/**
 * One headless viewer, which downloads media and plays none: its stalls are those
 * of a player that holds `bufferMs` of media. It plays what was captured at `t`
 * at `t + delay`, with the delay set by the first media it gets in the window;
 * media that arrives after its playout time is a stall, which lasts until the
 * buffer is full again.
 */
export class HeadlessViewer {
  stalls = 0;
  stalledMs = 0;
  skippedMs = 0;
  errors = [];
  #startedAt;
  #firstAt;
  #delay;
  // Where the media received so far ends, in capture time.
  #end;

  constructor({ bufferMs, from, until, latency }) {
    Object.assign(this, { bufferMs, from, until, latency });
  }

  start(at) {
    this.#startedAt = at;
  }

  /** Media captured at `capture`, `duration` long (0 for one frame), arrived at `arrival`. */
  media(capture, duration, arrival) {
    this.#firstAt ??= arrival;
    if (arrival < this.from || arrival > this.until) return;
    this.latency.add(arrival - capture);
    this.#delay ??= arrival - capture + this.bufferMs;
    const late = arrival - (capture + this.#delay);
    if (late > 0) {
      this.stalls++;
      this.stalledMs += late + this.bufferMs;
      this.#delay += late + this.bufferMs;
    }
    if (this.#end !== undefined && capture - this.#end > SKIP_MS) {
      this.skippedMs += capture - this.#end;
    }
    this.#end = Math.max(this.#end ?? 0, capture + duration);
  }

  error(message) {
    this.errors.push(message);
  }

  finish() {
    const started = this.#firstAt !== undefined && this.#firstAt <= this.until;
    if (!started) return this.#result(false, 0);
    const watched = this.until - Math.max(this.from, this.#firstAt);
    if (watched <= 0) return this.#result(true, 0);
    // Media that stopped coming: the player ran dry and stayed so.
    const dry = this.#delay === undefined ? this.from : this.#end + this.#delay;
    if (this.until > dry) {
      this.stalls++;
      this.stalledMs += this.until - dry;
    }
    return this.#result(true, watched);
  }

  #result(started, watchedMs) {
    return {
      started,
      startupMs: started ? this.#firstAt - this.#startedAt : undefined,
      watchedMs,
      stalls: this.stalls,
      stalledMs: Math.min(this.stalledMs, watchedMs),
      skippedMs: Math.min(this.skippedMs, watchedMs),
      errors: this.errors,
    };
  }
}

/**
 * A browser viewer: a real player, so its stalls are the times the picture stood
 * still. `shown` holds, for each new picture in the window, when it was painted
 * and how long after the time burned into it.
 */
export function browserViewer({ openedAt, firstAt, shown, errors }, { from, until, latency }) {
  const started = firstAt !== undefined && firstAt <= until;
  let stalls = 0;
  let stalledMs = 0;
  let last = Math.max(from, firstAt ?? from);
  const watchedMs = started ? Math.max(0, until - last) : 0;
  const stoodUntil = (at) => {
    if (at - last > FREEZE_MS) {
      stalls++;
      stalledMs += at - last;
    }
    last = at;
  };
  if (watchedMs > 0) {
    for (const [at, behind] of shown) {
      latency.add(behind);
      stoodUntil(at);
    }
    stoodUntil(until);
  }
  return {
    started,
    startupMs: started ? firstAt - openedAt : undefined,
    watchedMs,
    stalls,
    stalledMs: Math.min(stalledMs, watchedMs),
    skippedMs: undefined,
    errors,
  };
}

/** The figures of one tier's viewers. `asked` is how many should have watched. */
export function summarize(name, asked, viewers, latency) {
  const startup = new Histogram();
  const errors = new Map();
  let watched = 0;
  let stalled = 0;
  let skipped = 0;
  for (const viewer of viewers) {
    if (viewer.started) startup.add(viewer.startupMs);
    watched += viewer.watchedMs;
    stalled += viewer.stalledMs;
    skipped += viewer.skippedMs ?? 0;
    for (const error of viewer.errors) {
      // One line per kind of failure, not per URL or time.
      const kind = error.replace(/https?:\/\/\S+/g, "<url>").slice(0, 160);
      errors.set(kind, (errors.get(kind) ?? 0) + 1);
    }
  }
  const spread = (histogram) => ({
    p50: histogram.quantile(0.5),
    p95: histogram.quantile(0.95),
    max: histogram.quantile(1),
  });
  const share = (ms) => (watched ? ms / watched : undefined);
  return {
    name,
    asked,
    started: viewers.filter((v) => v.started).length,
    samples: latency.size,
    latencyMs: spread(latency),
    startupMs: spread(startup),
    stalls: viewers.reduce((sum, v) => sum + v.stalls, 0),
    stalledViewers: viewers.filter((v) => v.stalls > 0).length,
    stalledShare: share(stalled),
    skippedShare: viewers.some((v) => v.skippedMs !== undefined) ? share(skipped) : undefined,
    erroredViewers: viewers.filter((v) => v.errors.length > 0).length,
    errors: [...errors].sort((a, b) => b[1] - a[1]).map(([message, count]) => ({ message, count })),
  };
}

/** The MoQ browser players' moves to LL-HLS, when they could make them. */
function fallbacks(run, browserTiers) {
  if (!run.control) return "";
  const players = browserTiers.filter((b) => b.tier === "moq");
  const fell = players.filter((b) => b.changes.some((c) => c.tier === "fallback"));
  const reasons = new Map();
  for (const b of players) {
    for (const c of b.changes) {
      const key = `${c.tier} (${c.reason})`;
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
  }
  const list = [...reasons].map(([key, n]) => `${key} ${n}`).join(", ");
  return `## Fallback

MoQ browser players could fall back to LL-HLS and reported QoE to ${run.control}. ${fell.length} of ${players.length} fell back. Tier changes: ${list || "none"}.

`;
}

/** The report as Markdown, from the object that is also written as JSON. */
export function markdown({ run, tiers, browserTiers = [], failures }) {
  const ms = (v) => (v === undefined ? "–" : `${v}`);
  const percent = (v) => (v === undefined ? "–" : `${(v * 100).toFixed(2)}%`);
  const rows = tiers.map(
    (t) =>
      `| ${t.name} | ${t.started}/${t.asked} | ${ms(t.latencyMs.p50)} | ${ms(t.latencyMs.p95)} | ` +
      `${ms(t.latencyMs.max)} | ${ms(t.startupMs.p50)} / ${ms(t.startupMs.p95)} | ` +
      `${t.stalls} (${t.stalledViewers}) | ${percent(t.stalledShare)} | ` +
      `${percent(t.skippedShare)} | ${t.errors.reduce((n, e) => n + e.count, 0)} (${t.erroredViewers}) |`,
  );
  const errors = tiers.flatMap((t) =>
    t.errors.slice(0, 10).map((e) => `- ${t.name}: ${e.count} × ${e.message}`),
  );
  const offsets = (run.clockOffsetMs ?? [])
    .map((o) => `${o.stream} ${o.atStart} ms before the run, ${o.atEnd ?? "–"} ms after`)
    .join("; ");
  return `# switch-tv load test, ${run.startedAt}

${run.streams} streams (${run.video}), ${run.viewers} headless viewers (${run.moqViewers} MoQ, ${run.hlsViewers} LL-HLS) and ${run.browsers} browsers per tier.
Measured for ${run.durationS} s after a ${run.rampS} s ramp and ${run.warmupS} s of settling, at commit ${run.commit}.
Host: ${run.host.cpus} CPUs, load average ${run.host.loadAtStart} before the viewers started and ${run.host.loadAtEnd} at the end.
Everything, load generator included, ran on this one host over loopback.

| Tier | Viewers started | Latency p50 (ms) | p95 (ms) | max (ms) | Start-up p50 / p95 (ms) | Stalls (viewers) | Time stalled | Media skipped | Errors (viewers) |
|---|---|---|---|---|---|---|---|---|---|
${rows.join("\n")}

- **Headless latency** is capture to receipt: how long after a frame (MoQ) or the first frame of a part (LL-HLS) was drawn the viewer had it. Nothing is decoded or buffered. Capture times are the catalog clock's, less how far it ran ahead of the clock burned into each stream: ${offsets}.
- **Browser latency** is glass to glass: when the frame was painted minus the clock burned into it.
- **Headless stalls** are those of a player holding ${run.bufferMs.moq} ms (MoQ) or ${run.bufferMs.hls} ms (LL-HLS) of media. **Browser stalls** are the picture standing still for more than ${FREEZE_MS} ms.

${fallbacks(run, browserTiers)}## Errors

${errors.length ? errors.join("\n") : "None."}
${failures.length ? `\n## The run failed\n\n${failures.map((f) => `- ${f}`).join("\n")}\n` : ""}`;
}
