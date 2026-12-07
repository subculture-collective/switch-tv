// The moderator console's connection: it joins the channel, keeps the shown messages, the held
// queue, the open user and the audit log up to date, and runs the moderator calls. Everything
// it opens is closed when the page goes away.

import type { Centrifuge } from "centrifuge";
import { useCallback, useEffect, useRef, useState } from "react";
import { openSession } from "../chat-session.ts";
import {
  type Action,
  addMessage,
  type Held,
  type Message,
  QUEUE_POLL_MS,
  type UserHistory,
} from "../moderation.ts";

export interface OpenUser {
  id: string;
  name: string;
}

export interface Audit {
  actions: Action[];
  /** The entry the next page of the log starts before; none on the last page. */
  before?: number;
}

const failed = (what: string, error: unknown) => `${what} failed: ${(error as Error).message}`;

export function useDesk(
  gatewayUrl: string,
  channel: string,
  admin: boolean,
  setStatus: (status: string) => void,
) {
  const clientRef = useRef<Centrifuge | null>(null);
  /** The same as `user`, for calls that run after the render that set it. */
  const userRef = useRef<OpenUser | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [queue, setQueue] = useState<Held[]>([]);
  const [holdLinks, setHoldLinks] = useState(false);
  const [user, setUser] = useState<OpenUser | null>(null);
  const [history, setHistory] = useState<UserHistory>({ messages: [], actions: [] });
  const [audit, setAudit] = useState<Audit>({ actions: [] });

  /** Shows the messages held for review, oldest first, and the link rule. */
  const readQueue = useCallback(async (): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const { data } = await client.rpc("chat:pending", { channel });
      const review = data as { messages: Held[]; hold_links: boolean };
      setHoldLinks(review.hold_links);
      setQueue(review.messages);
    } catch (error) {
      setStatus(failed("review queue", error));
    }
  }, [channel, setStatus]);

  /** Shows a user's recent messages and the actions against them. */
  const readUser = useCallback(async (): Promise<void> => {
    const client = clientRef.current;
    const open = userRef.current;
    if (!client || !open) return;
    try {
      const { data } = await client.rpc("chat:user", { user_id: open.id });
      if (userRef.current !== open) return;
      setHistory(data as UserHistory);
    } catch (error) {
      setStatus(failed("user history", error));
    }
  }, [setStatus]);

  /** Shows the audit log's latest page, or the page before an entry. */
  const readAudit = useCallback(
    async (before?: number): Promise<void> => {
      const client = clientRef.current;
      if (!client) return;
      try {
        const { data } = await client.rpc("chat:audit", before ? { before } : {});
        const page = data as Audit;
        setAudit((shown) => ({
          actions: before ? [...shown.actions, ...page.actions] : page.actions,
          before: page.before,
        }));
      } catch (error) {
        setStatus(failed("audit log", error));
      }
    },
    [setStatus],
  );

  /** Reads the queue, the open user and the audit log again after an action. */
  const refresh = useCallback((): void => {
    void readQueue();
    void readUser();
    if (admin) void readAudit();
  }, [admin, readQueue, readUser, readAudit]);

  /** Calls a moderator method in the console's channel unless `args` names another. */
  const act = useCallback(
    async (method: string, args: Record<string, unknown>): Promise<void> => {
      const client = clientRef.current;
      if (!client) return;
      const name = method.replace("chat:", "");
      try {
        await client.rpc(method, { channel, ...args });
        setStatus(`done: ${name}`);
        // A deletion in another channel publishes nothing here.
        refresh();
      } catch (error) {
        setStatus(failed(name, error));
      }
    },
    [channel, refresh, setStatus],
  );

  /** Acts against the open user, in the console's channel. */
  const against = useCallback(
    (method: string, extra = {}) => {
      const open = userRef.current;
      if (open) void act(method, { user_id: open.id, ...extra });
    },
    [act],
  );

  const open = useCallback(
    async (id: string, name: string): Promise<void> => {
      const next = { id, name };
      userRef.current = next;
      setUser(next);
      await readUser();
    },
    [readUser],
  );

  useEffect(() => {
    let cancelled = false;
    let close = () => {};

    async function join(): Promise<void> {
      const { client, name } = await openSession(gatewayUrl);
      if (cancelled) {
        client.disconnect();
        return;
      }
      clientRef.current = client;
      const sub = client.newSubscription(channel);
      sub.on("subscribed", async () => {
        try {
          const { data } = await client.rpc("chat:history", { channel });
          setMessages((shown) => (data.messages as Message[]).reduce(addMessage, shown));
          await readQueue();
          setStatus(`moderating ${channel} as ${name}`);
        } catch (error) {
          setStatus(failed("history", error));
        }
      });
      sub.on("publication", ({ data }) => {
        if (data.type === "batch") {
          setMessages((shown) => (data.messages as Message[]).reduce(addMessage, shown));
          return;
        }
        // Another moderator's action, or one of ours.
        if (data.type === "delete") setMessages((shown) => shown.filter((m) => m.id !== data.id));
        refresh();
      });
      sub.on("error", (event) => setStatus(`channel error: ${event.error.message}`));
      sub.subscribe();
      client.connect();
      const timer = setInterval(() => void readQueue(), QUEUE_POLL_MS);
      if (admin) void readAudit();
      close = () => {
        clearInterval(timer);
        client.removeSubscription(sub);
        client.disconnect();
        clientRef.current = null;
      };
    }

    join().catch((error) => {
      if (!cancelled) setStatus(failed("chat", error));
    });
    return () => {
      cancelled = true;
      close();
    };
  }, [gatewayUrl, channel, admin, readQueue, readAudit, refresh, setStatus]);

  return {
    messages,
    queue,
    holdLinks,
    setHoldLinks,
    user,
    history,
    audit,
    act,
    against,
    open,
    readAudit,
  };
}
