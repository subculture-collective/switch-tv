// The moderator console: a channel's messages as they arrive, the messages held for review, each
// user's recent messages and the actions against them, one-click delete, time-out, ban and unban,
// slow mode and the link rule, and for admins the audit log. The calls are described in deploy/chat/README.md#moderator-console.
import type { Centrifuge } from "centrifuge";
import { openSession } from "./chat-session.ts";
import { chatConfig } from "./config.ts";
import { element } from "./dom.ts";

interface Message {
  id: string;
  channel: string;
  user_id: string;
  user: string;
  text: string;
  received_at_ms: number;
}

interface Held extends Message {
  reason: "link" | "classifier";
  score?: number;
}

interface Action {
  type: "delete" | "timeout" | "ban" | "unban" | "slow" | "approve" | "reject" | "links";
  channel: string;
  id?: string;
  user_id?: string;
  user?: string;
  until_ms?: number;
  slow_seconds?: number;
  hold_links?: boolean;
  at_ms: number;
  moderator: string;
  seq: number;
}

interface UserHistory {
  messages: Message[];
  actions: Action[];
}

/** How many of the channel's messages the console keeps on screen. */
const MAX_SHOWN = 200;
/** How often the queue of held messages is read again. Viewers are not told a message was held. */
const QUEUE_POLL_MS = 3000;

const status = element<HTMLElement>("status");
const messages = element<HTMLUListElement>("messages");
const queue = element<HTMLUListElement>("queue");
const holdLinks = element<HTMLInputElement>("hold-links");
const timeoutLength = element<HTMLSelectElement>("timeout-length");
const userSection = element<HTMLElement>("user");
const auditLog = element<HTMLUListElement>("audit-log");
const older = element<HTMLButtonElement>("older");

const time = (ms: number) => new Date(ms).toLocaleTimeString();

/** One line for an action in the log: who did what, and when. */
function describe(action: Action): string {
  const who = action.user || action.user_id;
  const what = {
    delete: `deleted a message from ${who || "someone"}`,
    timeout: `timed out ${who} until ${time(action.until_ms ?? 0)}`,
    ban: `banned ${who}`,
    unban: `unbanned ${who}`,
    slow: action.slow_seconds
      ? `set slow mode to ${action.slow_seconds} s`
      : "turned slow mode off",
    approve: `approved a message from ${who}`,
    reject: `rejected a message from ${who}`,
    links: action.hold_links ? "held messages with links" : "stopped holding messages with links",
  }[action.type];
  return `${time(action.at_ms)} ${action.moderator} ${what} in ${action.channel}`;
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const made = document.createElement("button");
  made.type = "button";
  made.textContent = label;
  made.addEventListener("click", onClick);
  return made;
}

async function run(): Promise<void> {
  const me = await fetch("/api/me");
  if (me.status === 401) {
    status.textContent = "moderators only: sign in on the account page";
    return;
  }
  if (!me.ok) {
    status.textContent = `account check failed: ${me.status}`;
    return;
  }
  const { role } = (await me.json()) as { role: string };
  if (role !== "moderator" && role !== "admin") {
    status.textContent = "moderators only";
    return;
  }

  const { gatewayUrl, channel } = chatConfig(import.meta.env, location.search);
  const { client, name } = await openSession(gatewayUrl);
  element("channel-title").textContent = `Chat in ${channel}`;
  element("channel").hidden = false;
  const admin = role === "admin";
  element("audit").hidden = !admin;
  const desk = new Console(client, channel);

  element<HTMLFormElement>("slow").addEventListener("submit", (event) => {
    event.preventDefault();
    desk.act("chat:slow", { seconds: Number(element<HTMLInputElement>("slow-seconds").value) });
  });
  /** Acts against the open user, in the console's channel. */
  const against = (method: string, extra = {}) => {
    if (desk.user) desk.act(method, { user_id: desk.user.id, ...extra });
  };
  element("timeout").addEventListener("click", () =>
    against("chat:timeout", { seconds: Number(timeoutLength.value) }),
  );
  holdLinks.addEventListener("change", () => desk.act("chat:links", { hold: holdLinks.checked }));
  element("ban").addEventListener("click", () => against("chat:ban"));
  element("unban").addEventListener("click", () => against("chat:unban"));
  older.addEventListener("click", () => desk.readAudit(Number(older.dataset.before)));

  const sub = client.newSubscription(channel);
  sub.on("subscribed", async () => {
    try {
      const { data } = await client.rpc("chat:history", { channel });
      for (const message of data.messages as Message[]) desk.show(message);
      await desk.readQueue();
      status.textContent = `moderating ${channel} as ${name}`;
    } catch (error) {
      status.textContent = `history failed: ${(error as Error).message}`;
    }
  });
  sub.on("publication", ({ data }) => {
    if (data.type === "batch") {
      for (const message of data.messages as Message[]) desk.show(message);
      return;
    }
    // Another moderator's action, or one of ours.
    if (data.type === "delete")
      messages.querySelector(`li[data-id="${CSS.escape(data.id)}"]`)?.remove();
    desk.refresh();
  });
  sub.on("error", (event) => {
    status.textContent = `channel error: ${event.error.message}`;
  });
  sub.subscribe();
  client.connect();
  setInterval(() => desk.readQueue(), QUEUE_POLL_MS);
  if (admin) await desk.readAudit();
}

class Console {
  /** The user whose history is open. */
  user: { id: string; name: string } | null = null;
  private client: Centrifuge;
  private channel: string;

  constructor(client: Centrifuge, channel: string) {
    this.client = client;
    this.channel = channel;
  }

  /** Calls a moderator method in the console's channel unless `args` names another. */
  async act(method: string, args: Record<string, unknown>): Promise<void> {
    try {
      await this.client.rpc(method, { channel: this.channel, ...args });
      status.textContent = `done: ${method.replace("chat:", "")}`;
      // A deletion in another channel publishes nothing here.
      this.refresh();
    } catch (error) {
      status.textContent = `${method.replace("chat:", "")} failed: ${(error as Error).message}`;
    }
  }

  /** Adds a message from the channel, in server receive order. */
  show(message: Message): void {
    if (messages.querySelector(`li[data-id="${CSS.escape(message.id)}"]`)) return;
    const item = document.createElement("li");
    item.dataset.id = message.id;
    item.dataset.receivedAt = String(message.received_at_ms);
    item.append(
      `${time(message.received_at_ms)} `,
      button(message.user, () => this.open(message.user_id, message.user)),
      `: ${message.text}`,
      button("Delete", () => this.act("chat:delete", { id: message.id, user_id: message.user_id })),
    );
    const later = [...messages.children].find(
      (other) => Number((other as HTMLElement).dataset.receivedAt) > message.received_at_ms,
    );
    messages.insertBefore(item, later ?? null);
    while (messages.children.length > MAX_SHOWN) messages.firstElementChild?.remove();
  }

  /** Shows the messages held for review, oldest first, and the link rule. */
  async readQueue(): Promise<void> {
    try {
      const { data } = await this.client.rpc("chat:pending", { channel: this.channel });
      const review = data as { messages: Held[]; hold_links: boolean };
      holdLinks.checked = review.hold_links;
      queue.replaceChildren(
        ...review.messages.map((message) => {
          const item = document.createElement("li");
          const why =
            message.reason === "link" ? "link" : `classifier ${message.score?.toFixed(2)}`;
          item.append(
            `${time(message.received_at_ms)} `,
            button(message.user, () => this.open(message.user_id, message.user)),
            `: ${message.text} (${why})`,
            button("Approve", () => this.act("chat:approve", { id: message.id })),
            button("Reject", () => this.act("chat:reject", { id: message.id })),
          );
          return item;
        }),
      );
    } catch (error) {
      status.textContent = `review queue failed: ${(error as Error).message}`;
    }
  }

  /** Shows a user's recent messages and the actions against them. */
  async open(id: string, name: string): Promise<void> {
    this.user = { id, name };
    element("user-title").textContent = name;
    userSection.hidden = false;
    await this.readUser();
  }

  async readUser(): Promise<void> {
    const user = this.user;
    if (!user) return;
    try {
      const { data } = await this.client.rpc("chat:user", { user_id: user.id });
      const history = data as UserHistory;
      if (this.user !== user) return;
      element("user-messages").replaceChildren(
        ...history.messages.map((message) => {
          const item = document.createElement("li");
          item.append(
            `${time(message.received_at_ms)} ${message.channel}: ${message.text}`,
            button("Delete", () =>
              this.act("chat:delete", {
                channel: message.channel,
                id: message.id,
                user_id: message.user_id,
              }),
            ),
          );
          return item;
        }),
      );
      element("user-actions").replaceChildren(...history.actions.map(line));
    } catch (error) {
      status.textContent = `user history failed: ${(error as Error).message}`;
    }
  }

  /** Shows the audit log's latest page, or the page before an entry. */
  async readAudit(before?: number): Promise<void> {
    try {
      const { data } = await this.client.rpc("chat:audit", before ? { before } : {});
      const page = data as { actions: Action[]; before?: number };
      const lines = page.actions.map(line);
      if (before) auditLog.append(...lines);
      else auditLog.replaceChildren(...lines);
      older.hidden = !page.before;
      older.dataset.before = String(page.before ?? "");
    } catch (error) {
      status.textContent = `audit log failed: ${(error as Error).message}`;
    }
  }

  /** Reads the queue, the open user and the audit log again after an action. */
  refresh(): void {
    this.readQueue();
    this.readUser();
    if (!element("audit").hidden) this.readAudit();
  }
}

function line(action: Action): HTMLLIElement {
  const item = document.createElement("li");
  item.textContent = describe(action);
  return item;
}

await run();
