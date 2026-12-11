// A signed-in viewer's follows, answered by the test: the list and the endpoints that change it.
import type { Page } from "@playwright/test";

export interface FollowedChannel {
  name: string;
  broadcast: string;
  live: boolean;
  viewers: number;
  started_at: string | null;
  last_live_at: string | null;
  title: string;
  category: string;
  tags: string[];
  language: string;
  mature: boolean;
}

/** A followed channel; live when it has viewers. */
export function followed(name: string, rest: Partial<FollowedChannel> = {}): FollowedChannel {
  return {
    name,
    broadcast: `${name.toLowerCase()}.hang`,
    live: false,
    viewers: 0,
    started_at: null,
    last_live_at: null,
    title: "",
    category: "",
    tags: [],
    language: "",
    mature: false,
    ...rest,
  };
}

export interface Follows {
  /** What GET /api/follows answers; PUT and DELETE change it. */
  list: FollowedChannel[];
  /** Each change received, such as "PUT alice". */
  calls: string[];
  /** Set to make PUT and DELETE wait for it, then answer. */
  hold?: Promise<void>;
  /** Set to refuse PUT with this status and reason. */
  refuse?: { status: number; error: string };
}

/** Answers the follow endpoints as a signed-in viewer's. */
export async function signedInFollows(page: Page, list: FollowedChannel[]): Promise<Follows> {
  const follows: Follows = { list, calls: [] };
  await page.route("**/api/me", (route) =>
    route.fulfill({ json: { email: "viewer@example.com", name: "Viewer", role: "viewer" } }),
  );
  await page.route("**/api/follows", (route) =>
    route.fulfill({ json: { channels: follows.list } }),
  );
  await page.route("**/api/channels/*/follow", async (route) => {
    const request = route.request();
    const channel = new URL(request.url()).pathname.split("/")[3] ?? "";
    follows.calls.push(`${request.method()} ${channel}`);
    await follows.hold;
    if (follows.refuse && request.method() === "PUT") {
      await route.fulfill({
        status: follows.refuse.status,
        json: { error: follows.refuse.error },
      });
      return;
    }
    follows.list =
      request.method() === "PUT"
        ? [...follows.list, followed(channel)]
        : follows.list.filter((c) => c.broadcast !== `${channel}.hang`);
    await route.fulfill({ status: 204 });
  });
  return follows;
}
