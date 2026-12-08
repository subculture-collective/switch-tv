// Channel emotes as the control plane serves them; see control/README.md#emotes.

export interface Emote {
  code: string;
  /** The image, on the same origin. */
  url: string;
  width: number;
  height: number;
}

/** The channel of an account: its display name in lower case, as in `<channel>.hang`. */
export function channelOf(name: string): string {
  return name.toLowerCase();
}

/** The path of a channel's emotes, or of one of them. */
export function emotesPath(channel: string, code?: string): string {
  const base = `/api/channels/${encodeURIComponent(channel)}/emotes`;
  return code === undefined ? base : `${base}/${encodeURIComponent(code)}`;
}

/** Standard base64 of the bytes, as the upload's JSON body carries the image. */
export function base64Of(bytes: Uint8Array): string {
  let binary = "";
  // In pieces, so the argument list stays short for large files.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
