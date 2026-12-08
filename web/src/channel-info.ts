// What a streamer says about their stream and channel, as the control plane keeps it; see
// control/README.md#channel-info. The server checks every rule.

export interface Link {
  label: string;
  url: string;
}

/** A block of the about section: plain text, an image and a link, any of which may be empty. */
export interface Panel {
  title: string;
  text: string;
  image_url: string;
  link_url: string;
}

export interface ChannelInfo {
  title: string;
  category: string;
  tags: string[];
  /** An ISO 639 code, or empty. */
  language: string;
  mature: boolean;
  avatar_url: string;
  about: string;
  links: Link[];
  panels: Panel[];
}

export const MAX_TAGS = 10;
export const MAX_LINKS = 5;
export const MAX_PANELS = 10;

/** The languages the account page offers, by ISO 639-1 code. */
export const LANGUAGES: Record<string, string> = {
  ar: "Arabic",
  de: "German",
  en: "English",
  es: "Spanish",
  fr: "French",
  hi: "Hindi",
  it: "Italian",
  ja: "Japanese",
  ko: "Korean",
  nl: "Dutch",
  pl: "Polish",
  pt: "Portuguese",
  ru: "Russian",
  sv: "Swedish",
  tr: "Turkish",
  uk: "Ukrainian",
  zh: "Chinese",
};

/** The name of a language code, or the code itself when the page does not know it. */
export function languageName(code: string): string {
  return LANGUAGES[code] ?? code;
}

export function infoPath(channel: string): string {
  return `/api/channels/${encodeURIComponent(channel)}/info`;
}

/** The channel of a stream such as `alice.hang`, or undefined for a broadcast that is not one. */
export function channelOfStream(stream: string): string | undefined {
  return /^([a-z0-9_]{3,25})\.hang$/.exec(stream)?.[1];
}

/** Tags as typed in one field: separated by commas or spaces, an optional leading #. */
export function parseTags(typed: string): string[] {
  return typed
    .split(/[\s,]+/)
    .map((tag) => tag.replace(/^#/, ""))
    .filter((tag) => tag !== "");
}

/** Whether the about section has anything to show. */
export function hasAbout(info: ChannelInfo): boolean {
  return info.about !== "" || info.links.length > 0 || info.panels.length > 0;
}
