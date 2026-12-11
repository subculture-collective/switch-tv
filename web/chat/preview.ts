// What a link in a message leads to, for the card on hovering it. controld reads the page, so
// this browser contacts no site the viewer did not open. See control/README.md#link-previews.

export interface LinkPreview {
  /** The host the link ends at. */
  site: string;
  title?: string;
  description?: string;
  /** A small image as a data URL. */
  image?: string;
}

const asked = new Map<string, Promise<LinkPreview | null>>();

/** The preview of the page at `href`, or null if it has none. Each is asked for once. */
export function loadPreview(
  href: string,
  get: (path: string) => Promise<Response> = fetch,
): Promise<LinkPreview | null> {
  const before = asked.get(href);
  if (before) return before;
  const answer = read(href, get);
  asked.set(href, answer);
  // Offline, or too many at once: the next hover asks again.
  answer.catch(() => asked.delete(href));
  return answer;
}

async function read(href: string, get: (path: string) => Promise<Response>) {
  const response = await get(`/api/preview?url=${encodeURIComponent(href)}`);
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new Error(`preview: ${response.status}`);
  return (await response.json()) as LinkPreview;
}
