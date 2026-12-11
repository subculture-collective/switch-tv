// Builds the pages and fails if a page's JavaScript at start is over its budget. A page's
// JavaScript at start is every script the HTML names and everything those import statically,
// each gzipped on its own (as a server sends it). Code a page fetches later, with import(), is
// not counted: it is not needed to show the page.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

/** The pages with a budget, in bytes gzipped. */
const budgets = [
  // A browser source in OBS starts on every scene change. React with react-dom is about 67 KB
  // alone, so the overlay does not use it (src/overlay.ts).
  { page: "overlay.html", limit: 60 * 1024 },
];

const out = mkdtempSync(path.join(tmpdir(), "zaal-budget-"));
try {
  try {
    execFileSync("npx", ["--no-install", "vite", "build", "--outDir", out, "--emptyOutDir"], {
      stdio: "pipe",
    });
  } catch (error) {
    process.stderr.write(error.stderr);
    throw error;
  }
  const assets = readdirSync(path.join(out, "assets"));
  let failed = false;
  for (const { page, limit } of budgets) {
    const html = readFileSync(path.join(out, page), "utf8");
    const files = new Set(
      [...html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="(\/[^"]+\.js)"/g)].map(
        (m) => m[1],
      ),
    );
    // The script tags name the entry; walk what each file imports.
    for (const file of files) {
      const code = readFileSync(path.join(out, file), "utf8");
      for (const m of code.matchAll(
        /(?:^|[;}\s])(?:import|export)\s*(?:[^"';()]*?\s*from\s*)?"\.\/([^"]+\.js)"/g,
      )) {
        files.add(`/assets/${m[1]}`);
      }
    }
    let total = 0;
    for (const file of [...files].sort()) {
      const size = gzipSync(readFileSync(path.join(out, file)), { level: 9 }).length;
      total += size;
      console.log(`  ${String(size).padStart(7)}  ${file}`);
    }
    const later = assets
      .filter((name) => name.endsWith(".js") && !files.has(`/assets/${name}`))
      .filter((name) => /^emoji-data-/.test(name));
    for (const name of later) {
      const size = gzipSync(readFileSync(path.join(out, "assets", name)), { level: 9 }).length;
      console.log(
        `  ${String(size).padStart(7)}  /assets/${name} (the emoji catalogue: fetched when a message needs it, not counted)`,
      );
    }
    const ok = total <= limit;
    failed ||= !ok;
    console.log(
      `${ok ? "ok" : "FAIL"}: ${page} loads ${total} bytes of JavaScript gzipped at start; the budget is ${limit}`,
    );
  }
  if (failed) process.exitCode = 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
