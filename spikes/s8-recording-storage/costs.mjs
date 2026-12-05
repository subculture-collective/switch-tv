// Spike S8: monthly cost of keeping recordings, from the sizes measure.mjs
// found and the list prices read on 2026-12-05 (sources in README.md).
//
// Usage: node costs.mjs

// Bytes of one 3-hour stream, in GB (10^9), and the tracks each choice stores.
const choices = [
  { kept: "every rendition", gb: 16.8, tracks: 5 },
  { kept: "source and audio", gb: 8.31, tracks: 2 },
];
const streams = [
  { label: "3 a week", perMonth: 13 },
  { label: "1 a day", perMonth: 30 },
  { label: "5 a day", perMonth: 150 },
];
const retentionDays = [7, 30, 90];
const SEGMENT_SECONDS = 4; // one object per track per segment

// Storage per month with `gb` stored all month and `puts` objects written.
const monthly = {
  // $0.015/GB-month after 10 GB; writes $4.50 a million after 1 million.
  "R2 ($)": (gb, puts) => Math.max(0, gb - 10) * 0.015 + Math.max(0, puts - 1e6) * 4.5e-6,
  // $6.95/TB-month after 10 GB; writes are free.
  "B2 ($)": (gb) => Math.max(0, gb - 10) * 0.00695,
  // €6.49 includes 1 TB; then €0.0087 per TB-hour, 730 hours a month. No VAT.
  "Hetzner (€)": (gb) => 6.49 + (Math.max(0, gb - 1000) / 1000) * 0.0087 * 730,
};

for (const { kept, gb, tracks } of choices) {
  console.log(`\n${kept}: ${gb} GB per 3-hour stream`);
  console.table(
    streams.flatMap(({ label, perMonth }) =>
      retentionDays.map((days) => {
        const stored = (perMonth / 30) * days * gb;
        const puts = (perMonth * tracks * 3 * 3600) / SEGMENT_SECONDS;
        const prices = Object.entries(monthly).map(([name, of]) => [
          name,
          of(stored, puts).toFixed(2),
        ]);
        return {
          streams: label,
          days,
          "stored GB": Math.round(stored),
          ...Object.fromEntries(prices),
        };
      }),
    ),
  );
}
