import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// Cross-origin isolation gives the player SharedArrayBuffer, and with it a smaller
// audio buffer (spike S3). Whatever serves a page that embeds the player should
// send both headers.
const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

// The account page calls the control plane on the same origin, as CrossOriginProtection in
// control/auth requires. CONTROL_URL is controld, `make control` by default.
const proxy = { "/api": process.env.CONTROL_URL || "http://127.0.0.1:4484" };

// `vite build` builds every page, not only index.html (deploy/web).
const pages = [
  "index",
  "account",
  "category",
  "channel",
  "chat",
  "clip",
  "compositor",
  "directory",
  "home",
  "following",
  "moderate",
  "overlay",
  "search",
  "stage",
  "vod",
];
const input = Object.fromEntries(
  pages.map((page) => [page, fileURLToPath(new URL(`${page}.html`, import.meta.url))]),
);

// scripts/dev.sh passes the host and port on the command line.
export default defineConfig({
  // React pages use the automatic JSX runtime (React 19).
  oxc: { jsx: { runtime: "automatic" } },
  server: { host: "127.0.0.1", headers, proxy },
  preview: { host: "127.0.0.1", headers },
  build: { rollupOptions: { input } },
});
