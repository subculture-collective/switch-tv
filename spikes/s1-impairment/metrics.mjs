// Shared arithmetic for measure.mjs and summarize.mjs.

/** A freeze is a gap longer than this between two changes of the frame clock. */
export const STALL_MS = 200;

export function percentile(sorted, p) {
	if (!sorted.length) return null;
	return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

export function stats(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return {
		n: sorted.length,
		min: sorted[0] ?? null,
		p50: percentile(sorted, 50),
		p95: percentile(sorted, 95),
		max: sorted.at(-1) ?? null,
	};
}

/**
 * samples: [time ms, latency ms or null, frame clock or null], one per animation
 * frame. Returns latency percentiles over the samples, which is what a viewer
 * sees at a random moment, and freezes of the frame clock.
 */
export function summarizeSteady(samples, internals, from, to) {
	const inside = samples.filter(([at]) => at >= from && at <= to);
	const latencies = inside.map(([, latency]) => latency).filter((v) => v !== null);
	const seconds = (to - from) / 1000;

	let changedAt = from;
	let clock = null;
	let frames = 0;
	const freezes = [];
	let skippedMs = 0;
	for (const [at, , value] of inside) {
		if (value === null || value === clock) continue;
		if (at - changedAt > STALL_MS) freezes.push(Math.round(at - changedAt));
		if (clock !== null) {
			const jump = (value - clock + 16777216) % 16777216;
			if (jump > STALL_MS && jump < 60000) skippedMs += jump;
		}
		changedAt = at;
		clock = value;
		frames++;
	}
	if (to - changedAt > STALL_MS) freezes.push(Math.round(to - changedAt));

	// Gaps between animation frames: the harness or the host stalling, which
	// would otherwise be counted against the player.
	let harnessGaps = 0;
	for (let i = 1; i < inside.length; i++) if (inside[i][0] - inside[i - 1][0] > 100) harnessGaps++;

	const during = internals.filter(({ at }) => at >= from && at <= to);
	const internal = (key) => stats(during.map((s) => s[key]).filter((v) => typeof v === "number")).p50;

	return {
		seconds,
		samples: inside.length,
		unreadable: inside.length - latencies.length,
		latency: stats(latencies),
		framesPerSecond: Math.round((frames / seconds) * 10) / 10,
		stalls: freezes.length,
		stallsPerMinute: Math.round((freezes.length * 600) / seconds) / 10,
		frozenMs: freezes.reduce((a, b) => a + b, 0),
		longestFreezeMs: freezes.length ? Math.max(...freezes) : 0,
		skippedContentMs: skippedMs,
		harnessGaps,
		playerDelayMs: internal("delay"),
		playerRttMs: internal("rtt"),
	};
}
