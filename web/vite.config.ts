import { defineConfig } from "vite";

// Cross-origin isolation gives the player SharedArrayBuffer, and with it a smaller
// audio buffer (spike S3). Whatever serves a page that embeds the player should
// send both headers.
const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

// scripts/dev.sh passes the host and port on the command line.
export default defineConfig({
  server: { host: "127.0.0.1", headers },
  preview: { host: "127.0.0.1", headers },
});
