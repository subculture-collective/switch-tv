import { defineConfig } from "vite";

// scripts/dev.sh passes the host and port on the command line.
export default defineConfig({
  server: { host: "127.0.0.1" },
});
