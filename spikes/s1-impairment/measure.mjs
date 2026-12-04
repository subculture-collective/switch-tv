// Spike S1 part 3: one measurement of the B1 watch page. Run by run.sh inside
// the client network namespace.
//
// The publisher draws its wall clock into every frame as 32 blocks (see
// publish-barcode.sh). In the page, a sampler reads those blocks back from the
// player's canvas once per animation frame, after the player has painted:
// latency = Date.now() - decoded clock. Publisher and browser share one clock.
//
// --mode steady: wait for the first frame, settle 5 s, sample for --window s.
// --mode ttff:   --count cold starts, each in a fresh browser context.
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { stats, summarizeSteady } from "./metrics.mjs";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const playwright = require("@playwright/test");

const { values: opt } = parseArgs({
	options: Object.fromEntries(
		["mode", "url", "cert", "browser", "delay", "cell", "netem", "window", "count", "shots", "load", "relay-cc", "relay-gso", "out"].map(
			(name) => [name, { type: "string" }],
		),
	),
});
const settleMs = 5000;
const firstFrameTimeoutMs = 30000;

/** Runs in the page before any of its scripts. */
function instrument({ cert, delay }) {
	const state = {
		samples: [], // [performance.now, latency ms or null, frame clock or null]
		internals: [], // once a second
		transports: [],
		playerStart: null,
		first: null,
	};
	window.__s1 = state;

	const hash = Uint8Array.from(cert.match(/../g), (byte) => Number.parseInt(byte, 16));
	const Native = window.WebTransport;
	window.WebTransport = class extends Native {
		constructor(url, options = {}) {
			super(url, { ...options, serverCertificateHashes: [{ algorithm: "sha-256", value: hash }] });
			const record = { created: performance.now() };
			state.transports.push(record);
			this.ready.then(
				() => {
					record.ready = performance.now();
				},
				(error) => {
					record.error = String(error);
				},
			);
			const closed = () => {
				record.closed = performance.now();
			};
			this.closed.then(closed, closed);
		}
	};

	new MutationObserver((_, observer) => {
		const player = document.querySelector("moq-watch");
		if (!player) return;
		if (delay !== "auto" && player.getAttribute("delay") === null) player.setAttribute("delay", delay);
		if (player.getAttribute("url")?.startsWith("https:")) {
			state.playerStart = performance.now();
			observer.disconnect();
		}
	}).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["url"] });

	const surface = new OffscreenCanvas(1280, 1).getContext("2d", { willReadFrequently: true });
	const decode = (canvas) => {
		if (canvas.width !== 1280 || canvas.height !== 720) return null;
		surface.drawImage(canvas, 0, 700, 1280, 1, 0, 0, 1280, 1);
		const row = surface.getImageData(0, 0, 1280, 1).data;
		let word = 0;
		for (let i = 0; i < 32; i++) {
			const green = row[(i * 40 + 20) * 4 + 1];
			if (green > 80 && green < 175) return null; // not clearly black or white
			if (green >= 175) word = (word | (1 << i)) >>> 0;
		}
		const value = word & 0xffffff;
		const check = (value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff;
		return check === word >>> 24 ? value : null;
	};

	let clock;
	const read = () => {
		const player = document.querySelector("moq-watch");
		const canvas = player?.querySelector("canvas");
		if (!canvas) return;
		const now = performance.now();
		const wall = Date.now();
		const value = decode(canvas);
		let latency = null;
		if (value !== null) {
			latency = ((wall % 16777216) - value + 16777216) % 16777216;
			if (latency > 60000) latency = null;
		}
		if (latency !== null && !state.first) state.first = { at: now, latency };
		state.samples.push([Math.round(now * 10) / 10, latency, latency === null ? null : value]);
		if (clock) clock.textContent = `page ${(wall / 1000).toFixed(3)}`;
	};
	// A message posted from the animation frame runs after every frame callback,
	// including the player's paint.
	const channel = new MessageChannel();
	channel.port1.onmessage = read;
	const tick = () => {
		channel.port2.postMessage(null);
		requestAnimationFrame(tick);
	};
	requestAnimationFrame(tick);

	setInterval(() => {
		const player = document.querySelector("moq-watch");
		if (!player?.sync) return;
		state.internals.push({
			at: Math.round(performance.now()),
			delay: player.sync.out.delay.peek(),
			jitter: player.sync.out.jitter.peek(),
			rtt: player.connection.probe.peek()?.rtt,
			frames: player.video.out.stats.peek()?.frameCount,
			bytes: player.video.out.stats.peek()?.bytesReceived,
			stalled: player.video.out.stalled.peek(),
		});
	}, 1000);

	// Page clock next to the video, only for screenshots checked by eye.
	addEventListener("DOMContentLoaded", () => {
		clock = document.createElement("div");
		clock.style.cssText =
			"position:fixed;right:24px;top:8px;z-index:9;font:700 40px monospace;color:#0f0;background:#000;padding:4px";
		document.body.appendChild(clock);
	});
}

const launch = () =>
	playwright[opt.browser].launch({
		args: opt.browser === "chromium" ? ["--autoplay-policy=no-user-gesture-required"] : [],
	});
let browser = await launch();

async function open() {
	const context = await browser.newContext({ viewport: { width: 1312, height: 820 } });
	const page = await context.newPage();
	const errors = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	await page.addInitScript(instrument, { cert: opt.cert, delay: opt.delay });
	await page.goto(opt.url);
	const started = await page
		.waitForFunction(() => window.__s1.first, null, { timeout: firstFrameTimeoutMs, polling: 100 })
		.then(
			() => true,
			(error) => {
				errors.push(error.message.split("\n")[0]);
				return false;
			},
		);
	return { context, page, errors, started };
}

/** Times of the first decoded frame, from navigation start and from player start. */
const startTimes = (page) =>
	page.evaluate(() => {
		const { first, playerStart, transports } = window.__s1;
		return {
			fromNavigation: first && Math.round(first.at),
			fromPlayerStart: first && Math.round(first.at - playerStart),
			transportReady: transports[0]?.ready && Math.round(transports[0].ready - playerStart),
			firstFrameLatency: first?.latency,
		};
	});

const result = {
	cell: opt.cell,
	netem: opt.netem,
	browser: `${opt.browser} ${browser.version()}`,
	playerDelay: opt.delay,
	relayCongestionControl: opt["relay-cc"],
	relayGso: opt["relay-gso"] === "true",
	hostLoad: Number(opt.load),
	date: new Date().toISOString(),
};

if (opt.mode === "steady") {
	const { context, page, errors, started } = await open();
	result.startup = await startTimes(page);
	if (started) {
		await page.waitForTimeout(settleMs);
		const from = await page.evaluate(() => performance.now());
		const shots = [];
		const count = Number(opt.shots);
		if (count > 0) {
			mkdirSync(`${opt.out}.shots`, { recursive: true });
			for (let i = 0; i < count; i++) {
				await page.waitForTimeout((Number(opt.window) * 1000) / (count + 1));
				const file = `${opt.out}.shots/${i}.png`;
				await page.screenshot({ path: file });
				shots.push(file);
			}
			const left = from + Number(opt.window) * 1000 - (await page.evaluate(() => performance.now()));
			if (left > 0) await page.waitForTimeout(left);
		} else {
			await page.waitForTimeout(Number(opt.window) * 1000);
		}
		const data = await page.evaluate(() => window.__s1);
		result.catalogJitterMs = await page.evaluate(() => {
			const catalog = document.querySelector("moq-watch").broadcast.out.catalog.peek();
			const jitter = (media) => Object.values(media?.renditions ?? {}).map((r) => r.jitter ?? null);
			return { video: jitter(catalog?.video), audio: jitter(catalog?.audio) };
		});
		result.window = summarizeSteady(data.samples, data.internals, from, from + Number(opt.window) * 1000);
		result.transports = data.transports.length;
		writeFileSync(`${opt.out}.samples.json`, JSON.stringify({ from, ...data }));
	} else {
		result.failed = `no frame within ${firstFrameTimeoutMs} ms`;
	}
	result.errors = errors.slice(0, 20);
	await context.close();
} else {
	result.starts = [];
	const errors = [];
	for (let i = 0; i < Number(opt.count); i++) {
		// A cold start that crashes the page counts as a failed start.
		try {
			const run = await open();
			errors.push(...run.errors);
			result.starts.push(await startTimes(run.page));
			await run.context.close();
		} catch (error) {
			errors.push(error.message.split("\n")[0]);
			result.starts.push({ fromPlayerStart: null });
			await browser.close().catch(() => {});
			browser = await launch();
		}
	}
	const column = (key) => stats(result.starts.map((start) => start[key]).filter((v) => v != null));
	result.summary = {
		started: result.starts.filter((start) => start.fromPlayerStart != null).length,
		of: result.starts.length,
		fromPlayerStart: column("fromPlayerStart"),
		fromNavigation: column("fromNavigation"),
		transportReady: column("transportReady"),
		firstFrameLatency: column("firstFrameLatency"),
	};
	result.errors = errors.slice(0, 20);
}

writeFileSync(`${opt.out}.json`, `${JSON.stringify(result, null, 1)}\n`);
const brief = opt.mode === "steady" ? (result.window ?? result.failed) : result.summary;
console.log(`${result.cell}@${result.playerDelay} ${opt.mode}: ${JSON.stringify(brief)}`);
await browser.close();
