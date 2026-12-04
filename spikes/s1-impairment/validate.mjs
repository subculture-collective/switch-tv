// Spike S1 part 3: checks the in-page decoder against screenshots. Decodes the
// block row from every screenshot of a run made with SHOTS=n and prints the
// frame clock it encodes, to compare by eye with the clock printed in the same
// screenshot.
//
// Usage: node validate.mjs <run.sh out-dir>
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";

const dir = process.argv[2];
if (!dir) {
	console.error("usage: node validate.mjs <run.sh out-dir>");
	process.exit(2);
}
const wrap = 2 ** 24;
for (const file of readdirSync(dir).sort()) {
	if (!file.endsWith(".shots")) continue;
	const json = `${dir}/${file.replace(/shots$/, "json")}`;
	if (!existsSync(json)) continue;
	const started = Date.parse(JSON.parse(readFileSync(json)).date);
	for (const shot of readdirSync(`${dir}/${file}`).sort()) {
		// Row y=797 of the 1312x820 viewport is the middle of the block row.
		const rgb = execFileSync("ffmpeg", [
			..."-v error -i".split(" "),
			`${dir}/${file}/${shot}`,
			..."-vf crop=1280:1:16:797 -f rawvideo -pix_fmt rgb24 -".split(" "),
		]);
		let word = 0;
		for (let i = 0; i < 32; i++) if (rgb[(i * 40 + 20) * 3 + 1] > 128) word = (word | (1 << i)) >>> 0;
		const value = word & 0xffffff;
		const valid = ((value ^ (value >>> 8) ^ (value >>> 16) ^ 0xa5) & 0xff) === word >>> 24;
		let ms = started - (started % wrap) + value;
		if (ms < started - 60000) ms += wrap;
		console.log(`${file}/${shot}: ${valid ? (ms / 1000).toFixed(3) : "unreadable"}`);
	}
}
