// The emotes a chat shows: those of the streamer's channel it belongs to, by code. No DOM, so
// it runs under `node --test`. See control/README.md#emotes.
import { channelOfStream } from "../src/channel-info.ts";
import { type Emote, emotesPath } from "../src/emotes.ts";

/**
 * Reads the emotes for `chatChannel` (`chat:alice.hang`). A chat that is no streamer's channel
 * has none.
 */
export async function loadEmotes(
  chatChannel: string,
  get: (path: string) => Promise<Response> = fetch,
): Promise<ReadonlyMap<string, Emote>> {
  const channel = channelOfStream(chatChannel.replace(/^chat:/, ""));
  if (!channel) return new Map();
  const response = await get(emotesPath(channel));
  if (!response.ok) return new Map();
  const { emotes } = (await response.json()) as { emotes: Emote[] };
  return new Map(emotes.map((emote) => [emote.code, emote]));
}
