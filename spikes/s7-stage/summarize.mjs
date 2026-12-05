// Prints one line per S7 result file: guest-to-guest delay, room-to-viewer delay,
// compositor cost and cold joins. Usage: node summarize.mjs .tools/s7/result-*.json
import { readFileSync } from "node:fs";

const fmt = (s) => (s?.n ? `${s.p50} / ${s.p95}` : "-");
for (const file of process.argv.slice(2)) {
  const r = JSON.parse(readFileSync(file, "utf8"));
  const g = Object.entries(r.guests ?? {});
  const video = g
    .map(([k, v]) => `${k.replace(/guest-/g, "")} ${fmt(v.video)} (${v.video.fps} fps)`)
    .join("; ");
  const audio = g.map(([, v]) => fmt(v.audioOnsetMs)).join("; ");
  const parts = [r.label, `video ${video}`, `audio ${audio}`];
  if (r.viewer)
    parts.push(`viewer guest ${fmt(r.viewer.guestA)}, compositor ${fmt(r.viewer.compositor)}`);
  if (r.compositorCost)
    parts.push(`cost ${r.compositorCost.cores} cores ${r.compositorCost.memoryMiB} MiB`);
  if (r.joins) parts.push(`joins ${r.joins.p50} / ${r.joins.max} ms, ${r.joins.failed} failed`);
  if (r.errors?.length) parts.push(`errors ${r.errors.length}`);
  console.log(parts.join(" | "));
}
