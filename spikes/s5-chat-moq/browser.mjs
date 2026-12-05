// Opens the spike's viewer page in Chromium, trusting the relay's development
// certificate as spike S1's harness does.
import { createRequire } from "node:module";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { chromium } = require("@playwright/test");

function pin(cert) {
	const hash = Uint8Array.from(cert.match(/../g), (byte) => Number.parseInt(byte, 16));
	const Native = window.WebTransport;
	window.WebTransport = class extends Native {
		constructor(url, options = {}) {
			super(url, { ...options, serverCertificateHashes: [{ algorithm: "sha-256", value: hash }] });
		}
	};
}

export async function launch({ page: base, relay, ws, cert }) {
	const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
	return {
		version: browser.version(),
		async open(query) {
			const context = await browser.newContext({ viewport: { width: 1312, height: 820 } });
			const page = await context.newPage();
			const errors = [];
			page.on("pageerror", (error) => errors.push(String(error)));
			page.on("console", (message) => {
				if (message.type() === "error") errors.push(message.text());
			});
			await page.addInitScript(pin, cert);
			const search = new URLSearchParams({ relay, ws, ...query });
			await page.goto(`${base}?${search}`);
			return { page, errors, close: () => context.close() };
		},
		close: () => browser.close(),
	};
}
