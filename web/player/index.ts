// The switch-tv player component. See README.md.
import { hlsEngine } from "./hls.ts";
import { moqEngine } from "./moq.ts";
import { Player, type PlayerOptions } from "./player.ts";
import { stageEngine } from "./stage.ts";

export type {
  Duration,
  FrontRow,
  FrontRowOffer,
  Latency,
  Player,
  PlayerError,
  PlayerEvents,
  PlayerOptions,
  RelayGrant,
  Rung,
  StageSeat,
  Tier,
  TierChange,
  TierReason,
} from "./player.ts";
export { type QoEBatch, type QoEEvent, type QoEOptions, reportQoE } from "./qoe.ts";

/** Adds a player to `container` and starts playing `options.broadcast`. */
export function createPlayer(container: HTMLElement, options: PlayerOptions): Player {
  return new Player(
    {
      live: moqEngine,
      fallback: hlsEngine,
      stage: stageEngine,
      liveSupported: () => typeof WebTransport === "function" && typeof VideoDecoder === "function",
    },
    container,
    options,
  );
}
