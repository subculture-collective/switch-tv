// Spike S1 part 3: pools the runs in run.sh output directories into one table
// and one JSON file.
//
// Usage: node summarize.mjs <results.json> <out-dir>...
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { percentile, stats } from "./metrics.mjs";

const [target, ...dirs] = process.argv.slice(2);
if (!dirs.length) {
	console.error("usage: node summarize.mjs <results.json> <out-dir>...");
	process.exit(2);
}

const sourceMbps = 3.0; // video only: the player is muted
/**
 * Video goodput over the window, and how many seconds into it a 5 s average
 * first fell below 80 % of the source rate (null: never).
 */
function goodput(log, seconds) {
	const during = log.internals.filter(({ at }) => at >= log.from && at <= log.from + seconds * 1000);
	const rate = (a, b) => ((b.bytes - a.bytes) * 8) / (b.at - a.at) / 1000;
	let degradedAfter = null;
	for (let i = 5; i < during.length && degradedAfter === null; i++) {
		if (rate(during[i - 5], during[i]) < 0.8 * sourceMbps) degradedAfter = Math.round((during[i - 5].at - log.from) / 1000);
	}
	return { goodputMbps: Number(rate(during[0], during.at(-1)).toFixed(2)), degradedAfterS: degradedAfter };
}

const runs = [];
const groups = new Map();
for (const dir of dirs) {
	for (const file of readdirSync(dir).sort()) {
		if (!/-(steady|ttff)-.*\.json$/.test(file) || file.endsWith(".samples.json")) continue;
		const path = `${dir}/${file}`;
		const run = JSON.parse(readFileSync(path));
		const tc = readFileSync(path.replace(/json$/, "tc.txt"), "utf8");
		// netem's own counters, server -> client first.
		run.netemPackets = [...tc.matchAll(/qdisc netem[^\n]*\n\s*Sent (\d+) bytes (\d+) pkt \(dropped (\d+)/g)].map(([, bytes, sent, dropped]) => ({
			sent: Number(sent),
			dropped: Number(dropped),
			meanBytes: Math.round(bytes / sent),
		}));
		run.pingRttMs = Number(tc.match(/= [\d.]+\/([\d.]+)\//)?.[1]);
		runs.push({ file, ...run });

		// Longer windows are reported on their own; cold starts join the 60 s rows.
		const long = run.window?.seconds > 60 ? Math.round(run.window.seconds) : "";
		run.relayGso ??= false;
		const key = [run.browser.split(" ")[0], run.cell, run.playerDelay, run.relayCongestionControl, long, run.relayGso].join("|");
		const group = groups.get(key) ?? { latencies: [], steady: [], starts: [], ttffRuns: [] };
		groups.set(key, group);
		if (file.includes("-ttff-")) {
			group.ttffRuns.push(run);
			group.starts.push(...run.starts);
		} else {
			group.steady.push(run);
			if (!run.window) continue;
			const log = JSON.parse(readFileSync(path.replace(/json$/, "samples.json")));
			Object.assign(run.window, goodput(log, run.window.seconds));
			const to = log.from + run.window.seconds * 1000;
			for (const [at, latency] of log.samples) {
				if (at >= log.from && at <= to && latency !== null) group.latencies.push(latency);
			}
		}
	}
}

const sum = (values) => values.reduce((a, b) => a + b, 0);
const round = (value, digits = 0) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);

const cells = [...groups].map(([key, group]) => {
	const [browser, cell, playerDelay, relayCongestionControl, , gso] = key.split("|");
	const windows = group.steady.map((run) => run.window).filter(Boolean);
	const seconds = sum(windows.map((w) => w.seconds));
	const sorted = group.latencies.sort((a, b) => a - b);
	const start = (name) => stats(group.starts.map((s) => s[name]).filter((v) => v != null));
	const mean = (name) => round(sum(windows.map((w) => w[name])) / windows.length, 1);
	return {
		browser,
		cell,
		netem: (group.steady[0] ?? group.ttffRuns[0]).netem,
		playerDelay,
		relayCongestionControl,
		relayGso: gso === "true",
		runs: windows.length,
		failedRuns: group.steady.length - windows.length,
		seconds: round(seconds),
		latencyP50: percentile(sorted, 50),
		latencyP95: percentile(sorted, 95),
		latencyMax: sorted.at(-1) ?? null,
		runP50: windows.map((w) => w.latency.p50),
		runP95: windows.map((w) => w.latency.p95),
		runStalls: windows.map((w) => w.stalls),
		runGoodputMbps: windows.map((w) => w.goodputMbps),
		degradedAfterS: windows.map((w) => w.degradedAfterS),
		runsDegraded: windows.filter((w) => w.degradedAfterS !== null).length,
		stallsPerMinute: round((sum(windows.map((w) => w.stalls)) * 60) / seconds, 1),
		frozenPercent: round(sum(windows.map((w) => w.frozenMs)) / (seconds * 10), 2),
		longestFreezeMs: windows.length ? Math.max(...windows.map((w) => w.longestFreezeMs)) : null,
		skippedPercent: round(sum(windows.map((w) => w.skippedContentMs)) / (seconds * 10), 2),
		framesPerSecond: mean("framesPerSecond"),
		harnessGaps: sum(windows.map((w) => w.harnessGaps)),
		playerDelayMs: windows.map((w) => w.playerDelayMs),
		playerRttMs: windows.map((w) => w.playerRttMs),
		starts: group.starts.length,
		failedStarts: group.starts.filter((s) => s.fromPlayerStart == null).length,
		ttffP50: start("fromPlayerStart").p50,
		ttffMax: start("fromPlayerStart").max,
		ttffFromNavigationP50: start("fromNavigation").p50,
		transportReadyP50: start("transportReady").p50,
		firstFrameLatencyP50: start("firstFrameLatency").p50,
		hostLoad: stats([...group.steady, ...group.ttffRuns].map((r) => r.hostLoad)),
	};
});

writeFileSync(target, `${JSON.stringify({ cells, runs }, null, 1)}\n`);

const show = (v) => v ?? "-";
console.log(
	"| Browser | Cell | netem (each direction) | Player delay | Runs × s | Latency p50 / p95 (ms) | Stalls/min | Frozen % | Longest freeze (ms) | Runs where goodput collapsed | First frame p50 / max (ms) |",
);
console.log("|---|---|---|---|---|---|---|---|---|---|---|");
for (const c of cells) {
	const cc = `${c.relayCongestionControl === "delay" ? "" : `, relay CC ${c.relayCongestionControl}`}${c.relayGso ? ", relay GSO on" : ""}`;
	const length = c.runs ? `${c.runs} × ${Math.round(c.seconds / c.runs)}` : "0";
	console.log(
		`| ${c.browser} | ${c.cell} | ${c.netem || "none"} | ${c.playerDelay}${cc} | ${length}${c.failedRuns ? ` (+${c.failedRuns} failed)` : ""} | ${show(c.latencyP50)} / ${show(c.latencyP95)} | ${show(c.stallsPerMinute)} | ${show(c.frozenPercent)} | ${show(c.longestFreezeMs)} | ${c.runs ? `${c.runsDegraded} of ${c.runs}` : "-"} | ${c.starts ? `${show(c.ttffP50)} / ${show(c.ttffMax)}${c.failedStarts ? ` (${c.failedStarts} of ${c.starts} failed)` : ""}` : "-"} |`,
	);
}

console.log("\n| Cell | Player delay | Run | p50 / p95 (ms) | Stalls | Goodput (Mbps) | Goodput fell below 2.4 Mbps after (s) | Host load |");
console.log("|---|---|---|---|---|---|---|---|");
for (const run of runs.filter((r) => r.window)) {
	const w = run.window;
	console.log(
		`| ${run.browser.startsWith("firefox") ? "Firefox " : ""}${run.cell} | ${run.playerDelay}${run.relayCongestionControl === "delay" ? "" : `, CC ${run.relayCongestionControl}`}${run.relayGso ? ", GSO on" : ""} | ${run.file.match(/steady-(\d+)/)[1]} (${Math.round(w.seconds)} s) | ${w.latency.p50} / ${w.latency.p95} | ${w.stalls} | ${w.goodputMbps} | ${w.degradedAfterS ?? "never"} | ${run.hostLoad} |`,
	);
}
