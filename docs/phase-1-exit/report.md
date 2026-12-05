# switch-tv load test, 2026-12-05T09:27:46.741Z

10 streams (1280x720 at 30 fps, H.264 3M with AAC), 1000 headless viewers (500 MoQ, 500 LL-HLS) and 3 browsers per tier.
Measured for 300 s after a 60 s ramp and 5 s of settling, at commit 53292c8 plus uncommitted changes.
Host: 24 CPUs, load average 5.9 before the viewers started and 47.8 at the end.
Everything, load generator included, ran on this one host over loopback.

| Tier            | Viewers started | Latency p50 (ms) | p95 (ms) | max (ms) | Start-up p50 / p95 (ms) | Stalls (viewers) | Time stalled | Media skipped | Errors (viewers) |
| --------------- | --------------- | ---------------- | -------- | -------- | ----------------------- | ---------------- | ------------ | ------------- | ---------------- |
| MoQ headless    | 500/500         | 49               | 101      | 252      | 6 / 123                 | 0 (0)            | 0.00%        | 0.00%         | 0 (0)            |
| MoQ browser     | 3/3             | 314              | 332      | 422      | 276 / 278               | 0 (0)            | 0.00%        | –             | 0 (0)            |
| LL-HLS headless | 500/500         | 641              | 703      | 834      | 5 / 88                  | 0 (0)            | 0.00%        | 0.00%         | 0 (0)            |
| LL-HLS browser  | 3/3             | 1986             | 2313     | 2318     | 319 / 321               | 0 (0)            | 0.00%        | –             | 0 (0)            |

- **Headless latency** is capture to receipt: how long after a frame (MoQ) or the first frame of a part (LL-HLS) was drawn the viewer had it. Nothing is decoded or buffered. Capture times are the catalog clock's, less how far it ran ahead of the clock burned into each stream: load-1.hang 105 ms before the run, 105 ms after; load-2.hang 132 ms before the run, 132 ms after; load-3.hang 168 ms before the run, 168 ms after; load-4.hang 168 ms before the run, 168 ms after; load-5.hang 103 ms before the run, 103 ms after; load-6.hang 165 ms before the run, 165 ms after; load-7.hang 136 ms before the run, 136 ms after; load-8.hang 129 ms before the run, 129 ms after; load-9.hang 107 ms before the run, 107 ms after; load-10.hang 168 ms before the run, 168 ms after.
- **Browser latency** is glass to glass: when the frame was painted minus the clock burned into it.
- **Headless stalls** are those of a player holding 300 ms (MoQ) or 1000 ms (LL-HLS) of media. **Browser stalls** are the picture standing still for more than 500 ms.

## Fallback

MoQ browser players could fall back to LL-HLS and reported QoE to http://127.0.0.1:4910. 0 of 3 fell back. Tier changes: live (start) 3.

## Errors

None.
