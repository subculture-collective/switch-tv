// Who watches what in a load test.

/** Viewers in one process at most; each MoQ process shares one UDP socket. */
export const PER_PROCESS = 100;

/**
 * Spreads `viewers` headless viewers over `streams` streams, `hlsShare` of them on
 * LL-HLS, in processes of one stream and tier each, and `browsers` browsers per
 * tier over the streams.
 */
export function plan({ streams: count, viewers, hlsShare, browsers }) {
  const streams = Array.from({ length: count }, (_, i) => `load-${i + 1}.hang`);
  const hlsViewers = Math.round(viewers * hlsShare);
  const tiers = { moq: viewers - hlsViewers, hls: hlsViewers };
  const processes = [];
  for (const [tier, total] of Object.entries(tiers)) {
    for (const [i, stream] of streams.entries()) {
      let left = Math.floor(total / count) + (i < total % count ? 1 : 0);
      for (; left > 0; left -= PER_PROCESS) {
        processes.push({ tier, stream, viewers: Math.min(left, PER_PROCESS) });
      }
    }
  }
  const views = Object.keys(tiers).flatMap((tier) =>
    Array.from({ length: browsers }, (_, i) => ({ tier, stream: streams[i % count] })),
  );
  return { streams, processes, views, moqViewers: tiers.moq, hlsViewers };
}
