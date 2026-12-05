// The switch-tv player component. See README.md.
import { moqEngine } from "./moq.ts";
import { Player, type PlayerOptions } from "./player.ts";

export type {
  Latency,
  Player,
  PlayerError,
  PlayerEvents,
  PlayerOptions,
  RelayGrant,
  Rung,
  Tier,
} from "./player.ts";

/** Adds a player to `container` and starts playing `options.broadcast`. */
export function createPlayer(container: HTMLElement, options: PlayerOptions): Player {
  return new Player(moqEngine, container, options);
}
