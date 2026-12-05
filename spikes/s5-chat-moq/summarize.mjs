// Pools the raw runs in one or more run.sh output directories into the tables in
// README.md, and writes the per-run numbers to results.json.
//
//   node summarize.mjs results.json <out-dir>...
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [target, ...dirs] = process.argv.slice(2);
const runs = [];
for (const dir of dirs) {
	for (const file of readdirSync(dir)) {
		if (!/^(live|join|deletes).*\.json$/.test(file)) continue;
		runs.push({ file: file.replace(/\.json$/, ""), ...JSON.parse(readFileSync(join(dir, file))) });
	}
}

const sorted = (values) => [...values].sort((a, b) => a - b);
const quantile = (values, q) =>
	values.length ? values[Math.min(values.length - 1, Math.floor(q * values.length))] : null;
function stats(list) {
	const v = sorted(list);
	return {
		n: v.length,
		min: v[0] ?? null,
		p50: quantile(v, 0.5),
		p95: quantile(v, 0.95),
		p99: quantile(v, 0.99),
		max: v.at(-1) ?? null,
	};
}

/** Per message of one live run: delays on both paths, and where its video frame was. */
function messages(run) {
	const out = [];
	let frame = 0;
	const ids = Object.entries(run.receivedAt)
		.filter(([, at]) => at >= run.from && at < run.to)
		.sort((a, b) => a[1] - b[1]);
	for (const [id, at] of ids) {
		const ws = run.arrived.ws?.[id];
		const moq = run.arrived[run.layout]?.[id];
		// The first frame on screen captured no earlier than the chat service got the message.
		while (frame < run.frames.length && run.frames[frame][1] < at) frame++;
		const shownAt = run.frames[frame]?.[0];
		out.push({
			ws: ws === undefined ? undefined : ws - at,
			moq: moq === undefined ? undefined : moq - at,
			video: shownAt === undefined ? undefined : shownAt - at,
		});
	}
	return out;
}

function summarize(list) {
	const have = (key) => list.filter((m) => m[key] !== undefined).map((m) => m[key]);
	const both = list.filter((m) => m.ws !== undefined && m.moq !== undefined);
	const video = have("video");
	const sync = (key) => {
		const timed = list.filter((m) => m.video !== undefined);
		const share = (late) =>
			timed.length
				? Math.round(
						(1000 * timed.filter((m) => m[key] === undefined || m[key] - m.video > late).length) /
							timed.length,
					) / 10
				: null;
		return { afterFramePct: share(0), over500Pct: share(500) };
	};
	return {
		messages: list.length,
		missing: { ws: list.length - have("ws").length, moq: list.length - have("moq").length },
		ws: stats(have("ws")),
		moq: stats(have("moq")),
		moqMinusWs: stats(both.map((m) => m.moq - m.ws)),
		moqFirstPct: both.length
			? Math.round((1000 * both.filter((m) => m.moq < m.ws).length) / both.length) / 10
			: null,
		videoDelay: video.length ? stats(video) : null,
		sync: video.length ? { ws: sync("ws"), moq: sync("moq") } : null,
	};
}

const live = runs.filter((r) => r.mode === "live");
const order = ["base", "d50", "d150", "d50-l1", "d50-l3", "d50-l5", "d50-j20o", "d50-bw4", "d50-bw2.5"];
const key = (r) => [r.video ? "video" : "novideo", r.tcpCongestionControl, r.layout, r.cell].join(" ");
const groups = Map.groupBy(live, key);
const pooled = [...groups]
	.map(([, list]) => ({
		cell: list[0].cell,
		layout: list[0].layout,
		video: list[0].video,
		tcp: list[0].tcpCongestionControl,
		runs: list.length,
		notReady: list.filter((r) => !r.ready).length,
		...summarize(list.flatMap(messages)),
	}))
	.sort(
		(a, b) =>
			b.video - a.video ||
			a.tcp.localeCompare(b.tcp) ||
			a.layout.localeCompare(b.layout) ||
			order.indexOf(a.cell) - order.indexOf(b.cell),
	);

const row = (cells) => console.log(`| ${cells.join(" | ")} |`);
const trio = (s) => `${s.p50} / ${s.p95} / ${s.p99}`;
console.log("\n### Delivery delay, ms from the chat service's receive time (p50 / p95 / p99)\n");
row([
	"netem",
	"MoQ layout",
	"video",
	"TCP",
	"runs",
	"messages",
	"WebSocket",
	"MoQ",
	"MoQ − WS, same message p50 / p95",
	"MoQ first",
	"max WS / MoQ",
	"missing WS / MoQ",
]);
row(Array(12).fill("---"));
for (const p of pooled) {
	row([
		p.cell,
		p.layout,
		p.video ? "yes" : "no",
		p.tcp,
		p.notReady ? `${p.runs} (${p.notReady} not ready)` : p.runs,
		p.messages,
		trio(p.ws),
		trio(p.moq),
		`${p.moqMinusWs.p50} / ${p.moqMinusWs.p95}`,
		`${p.moqFirstPct}%`,
		`${p.ws.max} / ${p.moq.max}`,
		`${p.missing.ws} / ${p.missing.moq}`,
	]);
}
console.log("\n### Against the video frame of the same moment\n");
row([
	"netem",
	"MoQ layout",
	"TCP",
	"video delay p50 / p95 (ms)",
	"after its frame: WS / MoQ",
	"more than 500 ms after: WS / MoQ",
]);
row(Array(6).fill("---"));
for (const p of pooled.filter((p) => p.sync)) {
	row([
		p.cell,
		p.layout,
		p.tcp,
		`${p.videoDelay.p50} / ${p.videoDelay.p95}`,
		`${p.sync.ws.afterFramePct}% / ${p.sync.moq.afterFramePct}%`,
		`${p.sync.ws.over500Pct}% / ${p.sync.moq.over500Pct}%`,
	]);
}

const joins = runs.filter((r) => r.mode === "join");
console.log("\n### Late join: ms from page start to the last 50 messages (median, and range)\n");
row(["netem", "path", "starts", "session ready", "chat broadcast found", "history complete"]);
row(Array(6).fill("---"));
const joinSummary = [];
for (const run of joins.sort((a, b) => order.indexOf(a.cell) - order.indexOf(b.cell))) {
	for (const [name, starts] of Object.entries(run.starts)) {
		const column = (field) => stats(starts.map((s) => s[field]).filter((v) => v != null));
		const entry = {
			cell: run.cell,
			path: name,
			starts: starts.length,
			session: column("session"),
			broadcast: column("broadcast"),
			history: column("history"),
		};
		joinSummary.push(entry);
		const text = (s) => (s.n ? `${s.p50} (${s.min}–${s.max})` : "");
		row([
			run.cell,
			name,
			`${entry.history.n} of ${starts.length}`,
			text(entry.session),
			text(entry.broadcast),
			text(entry.history),
		]);
	}
}

const perRun = live.map((r) => ({
	run: r.file,
	date: r.date,
	browser: r.browser,
	hostLoad: r.hostLoad,
	netem: r.netem,
	ready: r.ready,
	...summarize(messages(r)),
}));
const deletes = runs.filter((r) => r.file === "deletes" && r.noKeeper).map(({ file, ...rest }) => rest);
writeFileSync(target, `${JSON.stringify({ pooled, join: joinSummary, deletes, runs: perRun }, null, 1)}\n`);
