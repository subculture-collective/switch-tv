// The write side of spike S5: chat messages sent over the WebSocket, and the
// moderator delete the chat service does not have yet, sent straight to NATS.
//
// As a script it sends <rate> messages a second until killed:
//   node chat.mjs <ws-url> <rate>
import { createRequire } from "node:module";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { Centrifuge } = require("centrifuge");

export const channel = "chat:test.hang";

export function sender(url, name = "sender") {
	const client = new Centrifuge(url, { data: { name } });
	client.connect();
	return {
		send: async (text) => (await client.rpc("chat:send", { channel, text })).data,
		close: () => client.disconnect(),
	};
}

/** Publishes {"delete": id} where the bridge listens for moderator deletes. */
export function remove(natsUrl, id) {
	const { hostname, port } = new URL(natsUrl);
	const payload = JSON.stringify({ delete: id });
	return new Promise((resolve, reject) => {
		const socket = connect(Number(port), hostname, () => {
			socket.write(
				`CONNECT {"verbose":false}\r\nPUB chatmod.test.hang ${Buffer.byteLength(payload)}\r\n${payload}\r\nPING\r\n`,
			);
		});
		socket.on("data", (data) => {
			if (!data.includes("PONG")) return;
			socket.end();
			resolve();
		});
		socket.on("error", reject);
	});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [url, rate] = process.argv.slice(2);
	const chat = sender(url);
	const interval = 1000 / Number(rate);
	for (let n = 0; ; n++) {
		const text = `m${n} ${"x".repeat(60)}`;
		chat.send(text).catch((error) => console.error(`send ${n}: ${error.message}`));
		// Spread sends over the video frame and over any periodic timer.
		await new Promise((done) => setTimeout(done, interval * (0.5 + Math.random())));
	}
}
