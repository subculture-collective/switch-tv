// The viewer's preferences (#264), kept in this browser. Each takes effect on the next page load.
// Theme keeps its own key (theme.ts); theater mode shares the key the watch page already stores
// it under, so leaving theater mode there changes the default too. Storage can be missing or
// throw (private windows); a preference then reads as its default and lasts for the page only.

export const matureChoices = ["ask", "show", "hide"] as const;
/** ask: confirm before a mature stream plays (the default); show: play without asking; hide: leave
 * mature streams out of the directory and search. */
export type MatureChoice = (typeof matureChoices)[number];

export const qualityChoices = ["auto", "1080", "720", "480", "360"] as const;
/** The tallest picture to start with, in pixels of height, or auto. */
export type QualityChoice = (typeof qualityChoices)[number];

export const keys = {
  quality: "zaal-quality",
  captions: "zaal-captions",
  theater: "zaal-theater",
  mature: "zaal-mature",
} as const;

type Reader = Pick<Storage, "getItem">;
type Writer = Pick<Storage, "setItem">;

function read<T>(key: string, fallback: T, valid: (v: unknown) => v is T, storage: Reader): T {
  try {
    const saved = storage.getItem(key);
    if (saved === null) return fallback;
    const value: unknown = JSON.parse(saved);
    return valid(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown, storage: Writer): void {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Kept for this page only.
  }
}

const oneOf =
  <T extends string>(list: readonly T[]) =>
  (v: unknown): v is T =>
    typeof v === "string" && (list as readonly string[]).includes(v);
const isBool = (v: unknown): v is boolean => typeof v === "boolean";

export const getMature = (storage: Reader = localStorage): MatureChoice =>
  read(keys.mature, "ask", oneOf(matureChoices), storage);
export const setMature = (value: MatureChoice, storage: Writer = localStorage) =>
  write(keys.mature, value, storage);

export const getQuality = (storage: Reader = localStorage): QualityChoice =>
  read(keys.quality, "auto", oneOf(qualityChoices), storage);
export const setQuality = (value: QualityChoice, storage: Writer = localStorage) =>
  write(keys.quality, value, storage);

export const getCaptions = (storage: Reader = localStorage): boolean =>
  read(keys.captions, false, isBool, storage);
export const setCaptions = (value: boolean, storage: Writer = localStorage) =>
  write(keys.captions, value, storage);

export const getTheater = (storage: Reader = localStorage): boolean =>
  read(keys.theater, false, isBool, storage);
export const setTheater = (value: boolean, storage: Writer = localStorage) =>
  write(keys.theater, value, storage);

/** The rung to start on for a quality choice: the tallest that fits, else the shortest there is.
 * Undefined means automatic: the choice is auto, or no rung has a known height. */
export function rungFor<R extends { height?: number }>(
  rungs: R[],
  choice: QualityChoice,
): R | undefined {
  if (choice === "auto") return undefined;
  const limit = Number(choice);
  const sized = rungs.filter((r): r is R & { height: number } => (r.height ?? 0) > 0);
  const fits = sized.filter((r) => r.height <= limit).sort((a, b) => b.height - a.height);
  return fits[0] ?? sized.sort((a, b) => a.height - b.height)[0];
}

/** The streams to list: mature ones are left out when the viewer chose to hide them. */
export function listable<T extends { mature?: boolean }>(items: T[], choice: MatureChoice): T[] {
  return choice === "hide" ? items.filter((i) => !i.mature) : items;
}
