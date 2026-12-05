// What a moderator delete does on each MoQ layout, for a viewer already there,
// for one who joins afterwards, and for one who asks for every retained frame.
// The WebSocket path is not checked: the chat service cannot delete yet.
// Run by run.sh before the load sender starts, without impairment.
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { launch } from "./browser.mjs";
import { remove, sender } from "./chat.mjs";

const { values: opt } = parseArgs({
	options: Object.fromEntries(
		["page", "relay", "ws", "nats", "cert", "out"].map((name) => [name, { type: "string" }]),
	),
});
const layouts = ["log", "window", "state", "statenow"];
const browser = await launch(opt);
const chat = sender(opt.ws, "mod-test");

const view = (viewer) =>
	viewer.page.evaluate(
		(names) => Object.fromEntries(names.map((name) => [name, window.__s5.shown(name)])),
		layouts,
	);

async function open(query) {
	const viewer = await browser.open(query);
	await viewer.page.waitForFunction(() => window.__s5.broadcast);
	return viewer;
}

/**
 * Sends five messages, deletes the middle one, sends one more. With `keeper`,
 * other viewers hold every track open asking for all retained groups from before
 * the delete, so the relay has reason to keep them.
 */
async function round(keeper) {
	const secret = `secret ${keeper ? "two" : "one"}: delete me`;
	const live = await open({ layouts: layouts.join(",") });
	const keepers = [];
	if (keeper) {
		for (const name of layouts) {
			const viewer = await open({ paths: "moq", layouts: "" });
			await viewer.page.evaluate((name) => {
				window.__s5.raw(name, 120_000);
			}, name);
			keepers.push(viewer);
		}
	}
	await sleep(1000);
	let target;
	for (const text of ["keep 1", "keep 2", secret, "keep 3", "keep 4"]) {
		const message = await chat.send(text);
		if (text === secret) target = message.id;
	}
	await sleep(1000);
	const before = await view(live);
	await remove(opt.nats, target);
	await sleep(1000);
	await chat.send("keep 5");
	await sleep(1000);
	const after = await view(live);

	const joiner = await open({ layouts: layouts.join(",") });
	await sleep(3000);
	const late = await view(joiner);

	const retained = {};
	for (const name of layouts) {
		// A fresh page for each, so no earlier subscription of its own shapes what it gets.
		const reader = await open({ paths: "moq", layouts: "" });
		const frames = await reader.page.evaluate((name) => window.__s5.raw(name, 3000), name);
		retained[name] = {
			frames: frames.length,
			holdSecret: frames.filter((frame) => frame.includes(secret)).length,
		};
		await reader.close();
	}
	const errors = [...live.errors, ...joiner.errors].slice(0, 10);
	for (const viewer of [live, joiner, ...keepers]) await viewer.close();

	const shown = (views) =>
		Object.fromEntries(Object.entries(views).map(([name, texts]) => [name, texts.includes(secret)]));
	return {
		shownBeforeDelete: shown(before),
		shownAfterDelete: shown(after),
		shownToLateJoiner: shown(late),
		retainedFrames: retained,
		errors,
	};
}

const result = { noKeeper: await round(false), keeper: await round(true) };
writeFileSync(`${opt.out}.json`, `${JSON.stringify(result, null, 1)}\n`);
console.log(JSON.stringify(result, null, 1));
chat.close();
await browser.close();
