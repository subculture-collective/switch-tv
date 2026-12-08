// The moderator console: a channel's messages as they arrive, the messages held for review, each
// user's recent messages and the actions against them, one-click delete, time-out, ban and unban,
// slow mode and the link rule, and for admins the audit log. The calls are described in
// deploy/chat/README.md#moderator-console.

import { type FormEvent, useEffect, useState } from "react";
import { chatConfig } from "../config.ts";
import { describeAction, time } from "../moderation.ts";
import "../styles/moderate.css";
import { ReportList } from "./ReportList.tsx";
import { Shell } from "./Shell.tsx";
import { useDesk } from "./useDesk.ts";

interface Access {
  admin: boolean;
}

export function Moderate() {
  const [status, setStatus] = useState("checking your account");
  const [access, setAccess] = useState<Access | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function check(): Promise<void> {
      try {
        const me = await fetch("/api/me", { signal: controller.signal });
        if (me.status === 401) {
          setStatus("moderators only: sign in on the account page");
          return;
        }
        if (!me.ok) {
          setStatus(`account check failed: ${me.status}`);
          return;
        }
        const { role } = (await me.json()) as { role: string };
        if (role !== "moderator" && role !== "admin") {
          setStatus("moderators only");
          return;
        }
        setAccess({ admin: role === "admin" });
      } catch (error) {
        if (!controller.signal.aborted) {
          setStatus(`account check failed: ${(error as Error).message}`);
        }
      }
    }
    void check();
    return () => controller.abort();
  }, []);

  return (
    <Shell>
      <h1>Zaal moderation</h1>
      <p role="status" className="quiet">
        {status}
      </p>
      {access && <Desk admin={access.admin} setStatus={setStatus} />}
      {access && <ReportList />}
    </Shell>
  );
}

function Desk({ admin, setStatus }: { admin: boolean; setStatus: (status: string) => void }) {
  const [{ gatewayUrl, channel }] = useState(() => chatConfig(import.meta.env, location.search));
  const desk = useDesk(gatewayUrl, channel, admin, setStatus);
  const [slowSeconds, setSlowSeconds] = useState("0");
  const [timeoutSeconds, setTimeoutSeconds] = useState("600");

  const setSlow = (event: FormEvent) => {
    event.preventDefault();
    void desk.act("chat:slow", { seconds: Number(slowSeconds) });
  };

  return (
    <div className="console">
      <section id="channel" aria-labelledby="channel-title">
        <h2 id="channel-title">Chat in {channel}</h2>
        <form onSubmit={setSlow}>
          <label>
            Slow mode, seconds{" "}
            <input
              type="number"
              min="0"
              max="600"
              required
              value={slowSeconds}
              onChange={(event) => setSlowSeconds(event.target.value)}
            />
          </label>
          <button type="submit">Set slow mode</button>
        </form>
        <p>
          <label>
            <input
              type="checkbox"
              checked={desk.holdLinks}
              onChange={(event) => {
                desk.setHoldLinks(event.target.checked);
                void desk.act("chat:links", { hold: event.target.checked });
              }}
            />{" "}
            Hold messages with links for review
          </label>
        </p>
        <p>
          <label>
            Time-out length{" "}
            <select
              value={timeoutSeconds}
              onChange={(event) => setTimeoutSeconds(event.target.value)}
            >
              <option value="60">1 minute</option>
              <option value="600">10 minutes</option>
              <option value="3600">1 hour</option>
              <option value="86400">1 day</option>
            </select>
          </label>
        </p>
        <h3>Held for review</h3>
        <ul aria-label="Held for review">
          {desk.queue.map((message) => (
            <li key={message.id}>
              {time(message.received_at_ms)}{" "}
              <button type="button" onClick={() => void desk.open(message.user_id, message.user)}>
                {message.user}
              </button>
              : {message.text} (
              {message.reason === "link" ? "link" : `classifier ${message.score?.toFixed(2)}`})
              <button
                type="button"
                onClick={() => void desk.act("chat:approve", { id: message.id })}
              >
                Approve
              </button>
              <button
                type="button"
                onClick={() => void desk.act("chat:reject", { id: message.id })}
              >
                Reject
              </button>
            </li>
          ))}
        </ul>
        <h3>Messages</h3>
        <ul aria-label="Messages">
          {desk.messages.map((message) => (
            <li key={message.id}>
              {time(message.received_at_ms)}{" "}
              <button type="button" onClick={() => void desk.open(message.user_id, message.user)}>
                {message.user}
              </button>
              : {message.text}
              <button
                type="button"
                onClick={() =>
                  void desk.act("chat:delete", { id: message.id, user_id: message.user_id })
                }
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      </section>

      {desk.user && (
        <section id="user" aria-labelledby="user-title">
          <h2 id="user-title">{desk.user.name}</h2>
          <p>
            <button
              type="button"
              onClick={() => desk.against("chat:timeout", { seconds: Number(timeoutSeconds) })}
            >
              Time out
            </button>
            <button type="button" onClick={() => desk.against("chat:ban")}>
              Ban
            </button>
            <button type="button" onClick={() => desk.against("chat:unban")}>
              Unban
            </button>
          </p>
          <h3>Recent messages, any channel</h3>
          <ul aria-label="Their messages">
            {desk.history.messages.map((message) => (
              <li key={message.id}>
                {time(message.received_at_ms)} {message.channel}: {message.text}
                <button
                  type="button"
                  onClick={() =>
                    void desk.act("chat:delete", {
                      channel: message.channel,
                      id: message.id,
                      user_id: message.user_id,
                    })
                  }
                >
                  Delete
                </button>
              </li>
            ))}
          </ul>
          <h3>Actions against them</h3>
          <ul aria-label="Actions against them">
            {desk.history.actions.map((action, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a replaced list of text lines.
              <li key={`${action.seq}-${i}`}>{describeAction(action)}</li>
            ))}
          </ul>
        </section>
      )}

      {admin && (
        <section id="audit" aria-labelledby="audit-title">
          <h2 id="audit-title">Audit log</h2>
          <ul aria-label="Audit log">
            {desk.audit.actions.map((action, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: log entries are only ever appended.
              <li key={`${action.seq}-${i}`}>{describeAction(action)}</li>
            ))}
          </ul>
          {desk.audit.before ? (
            <button type="button" onClick={() => void desk.readAudit(desk.audit.before)}>
              Older
            </button>
          ) : null}
        </section>
      )}
    </div>
  );
}
