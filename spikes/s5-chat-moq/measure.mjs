// One measurement, run by run.sh inside the client network namespace.
//
// --mode live: open one viewer that reads the chat on both paths, wait until all
//   deliver, settle 5 s, then keep every message the chat service received in
//   the next --window seconds, plus 5 s for late ones.
// --mode join: --count cold starts of a viewer on one path at a time, timing how
//   long until the last 50 messages are there.
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { launch } from "./browser.mjs";

const names = ["mode", "page", "relay", "ws", "cert", "cell", "netem", "layout", "video"];
const { values: opt } = parseArgs({
	options: Object.fromEntries(
		[...names, "window", "count", "load", "tcp-cc", "out"].map((name) => [name, { type: "string" }]),
	),
});
const browser = await launch(opt);
const result = {
	mode: opt.mode,
	cell: opt.cell,
	netem: opt.netem,
	browser: `chromium ${browser.version}`,
	tcpCongestionControl: opt["tcp-cc"],
	hostLoad: Number(opt.load),
	date: new Date().toISOString(),
};

if (opt.mode === "live") {
	Object.assign(result, { layout: opt.layout, video: opt.video === "1" });
	const { page, errors } = await browser.open({ layouts: opt.layout, video: opt.video });
	const ready = await page
		.waitForFunction(
			([layout, video]) => {
				const { paths, frames } = window.__s5;
				const live = (name) => Object.keys(paths[name]?.arrived ?? {}).length > 0;
				return live("ws") && live(layout) && (!video || frames.length > 0);
			},
			[opt.layout, opt.video === "1"],
			{ timeout: 45_000, polling: 100 },
		)
		.then(
			() => true,
			(error) => {
				errors.push(error.message.split("\n")[0]);
				return false;
			},
		);
	await page.waitForTimeout(5000);
	const from = Date.now();
	await page.waitForTimeout(Number(opt.window) * 1000);
	const to = Date.now();
	await page.waitForTimeout(5000);
	const data = await page.evaluate(() => {
		const { receivedAt, paths, frames } = window.__s5;
		return {
			receivedAt,
			frames,
			arrived: Object.fromEntries(Object.entries(paths).map(([name, p]) => [name, p.arrived])),
		};
	});
	Object.assign(result, { ready, from, to, errors: errors.slice(0, 20), ...data });
} else {
	result.starts = {};
	for (const name of ["ws", "window", "state"]) {
		const starts = [];
		for (let i = 0; i < Number(opt.count); i++) {
			const query = name === "ws" ? { paths: "ws", layouts: "" } : { paths: "moq", layouts: name };
			const viewer = await browser.open(query);
			const done = await viewer.page
				.waitForFunction((name) => window.__s5.history(name), name, {
					timeout: 30_000,
					polling: 20,
				})
				.then(
					() => true,
					() => false,
				);
			const times = await viewer.page.evaluate((name) => {
				const s = window.__s5;
				const since = (at) => (at === undefined ? null : Math.round(at - s.started));
				return {
					session: since(name === "ws" ? s.wsConnectedAt : s.sessionAt),
					broadcast: since(s.broadcastAt),
					history: since(s.history(name)),
				};
			}, name);
			if (!done) times.errors = viewer.errors.slice(0, 5);
			starts.push(times);
			await viewer.close();
		}
		result.starts[name] = starts;
		const ok = starts.filter((s) => s.history !== null);
		console.log(
			`${opt.cell} join ${name}: ${ok.length}/${starts.length}, history ms ${ok
				.map((s) => s.history)
				.sort((a, b) => a - b)
				.join(" ")}`,
		);
	}
}
writeFileSync(`${opt.out}.json`, JSON.stringify(result));
await browser.close();
if (opt.mode === "live") {
	const count = (name) => Object.keys(result.arrived[name] ?? {}).length;
	console.log(
		`${opt.cell} ${opt.layout} video=${opt.video}: ws ${count("ws")}, ${opt.layout} ${count(opt.layout)}, frames ${result.frames.length}`,
	);
}
