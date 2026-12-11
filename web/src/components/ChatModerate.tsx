// Moderating from the chat column: a delete button on each row, and in the user card the time-out,
// ban and unban controls. Both call the chat service's existing moderator calls through the
// room; the service refuses anyone who is not a moderator, so a viewer who got hold of these
// would only get a 403. The lengths and the reading of a user's standing are in
// web/src/moderation.ts.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ChatLine, ChatRoom } from "../../chat/room.ts";
import { customTimeout, restriction, TIMEOUT_PRESETS, TIMEOUT_UNITS, time } from "../moderation.ts";

/** What a room gives a moderator to act with. */
export type Moderation = Pick<ChatRoom, "moderate" | "userActions" | "config">;

/** Deletes a line; undefined when this viewer does not moderate, so the rows get no button. */
export function useDelete(moderation: Moderation | null): ((line: ChatLine) => void) | undefined {
  // Stable, so that rows do not render again.
  return useMemo(
    () =>
      moderation
        ? (line) => {
            // The status line says why it failed.
            moderation.moderate("delete", { id: line.id, user_id: line.userId }).catch(() => {});
          }
        : undefined,
    [moderation],
  );
}

export function DeleteButton({
  line,
  onDelete,
}: {
  line: ChatLine;
  onDelete: (line: ChatLine) => void;
}) {
  return (
    <button
      type="button"
      className="chat-delete"
      aria-label={`Delete message from ${line.user}`}
      title="Delete"
      onClick={() => onDelete(line)}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5" />
      </svg>
    </button>
  );
}

/** What the card knows of the user's standing here, or that it could not be read. */
type Standing = { banned: boolean; timeoutUntil: number } | { error: string } | null;

/** Time-out, ban and unban for the user of a card. A ban asks first; a time-out does not. */
export function ModerationPanel({
  moderation,
  userId,
  name,
}: {
  moderation: Moderation;
  userId: string;
  name: string;
}) {
  const heading = useId();
  const [standing, setStanding] = useState<Standing>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [amount, setAmount] = useState("30");
  const [unit, setUnit] = useState<keyof typeof TIMEOUT_UNITS>("minutes");
  const ban = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const { channel } = moderation.config;

  async function read(): Promise<void> {
    try {
      const actions = await moderation.userActions(userId);
      setStanding(restriction(actions, channel, Date.now()));
    } catch (failure) {
      setStanding({ error: (failure as Error).message });
    }
  }

  // The first look, and again for another user.
  // biome-ignore lint/correctness/useExhaustiveDependencies: read is the same for the same user
  useEffect(() => {
    setStanding(null);
    setNote("");
    setError("");
    setConfirming(false);
    void read();
  }, [userId]);

  useEffect(() => {
    if (confirming) confirm.current?.focus();
  }, [confirming]);

  async function run(
    method: "timeout" | "ban" | "unban",
    done: string,
    seconds?: number,
  ): Promise<void> {
    setBusy(true);
    setNote("");
    setError("");
    setConfirming(false);
    try {
      await moderation.moderate(method, { user_id: userId, seconds });
      setNote(done);
      await read();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const custom = customTimeout(Number(amount), unit);
  const state = standing && !("error" in standing) ? standing : null;
  return (
    <section className="chat-card-mod" aria-labelledby={heading}>
      <h4 id={heading}>Moderation</h4>
      {standing === null && <p className="chat-card-note">Reading their record…</p>}
      {standing && "error" in standing && (
        <p className="chat-card-note" role="alert">
          Could not read their record: {standing.error}
        </p>
      )}
      {state?.banned && <p className="chat-card-note">Banned from this channel.</p>}
      {state && !state.banned && state.timeoutUntil > 0 && (
        <p className="chat-card-note">Timed out until {time(state.timeoutUntil)}.</p>
      )}
      {state && (state.banned || state.timeoutUntil > 0) && (
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void run("unban", `Lifted the restrictions on ${name}.`)}
        >
          {state.banned ? "Unban" : "Lift time-out"}
        </button>
      )}
      {state && !state.banned && (
        <>
          <fieldset className="chat-card-times">
            <legend className="sr">Time out</legend>
            {TIMEOUT_PRESETS.map(({ seconds, label }) => (
              <button
                key={seconds}
                type="button"
                className="btn"
                disabled={busy}
                aria-label={`Time out for ${label}`}
                onClick={() => void run("timeout", `Timed out ${name} for ${label}.`, seconds)}
              >
                {label}
              </button>
            ))}
          </fieldset>
          <form
            className="chat-card-custom"
            onSubmit={(event) => {
              event.preventDefault();
              if ("seconds" in custom) {
                void run("timeout", `Timed out ${name} for ${amount} ${unit}.`, custom.seconds);
              }
            }}
          >
            <label>
              Custom length
              <input
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
              />
            </label>
            <select
              aria-label="Unit"
              value={unit}
              onChange={(event) => setUnit(event.target.value as keyof typeof TIMEOUT_UNITS)}
            >
              {Object.keys(TIMEOUT_UNITS).map((each) => (
                <option key={each} value={each}>
                  {each}
                </option>
              ))}
            </select>
            <button type="submit" className="btn" disabled={busy || !("seconds" in custom)}>
              Time out
            </button>
          </form>
          {"error" in custom && <p className="chat-card-note">{custom.error}</p>}
          {confirming ? (
            <fieldset className="chat-card-confirm">
              <legend className="sr">Confirm ban</legend>
              <p className="chat-card-note">Ban {name} from this channel?</p>
              <button
                ref={confirm}
                type="button"
                className="btn fill"
                disabled={busy}
                onClick={() => void run("ban", `Banned ${name}.`)}
              >
                Confirm ban
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setConfirming(false);
                  setTimeout(() => ban.current?.focus());
                }}
              >
                Cancel
              </button>
            </fieldset>
          ) : (
            <button
              ref={ban}
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => setConfirming(true)}
            >
              Ban
            </button>
          )}
        </>
      )}
      {note && (
        <p className="chat-card-note" role="status">
          {note}
        </p>
      )}
      {error && (
        <p className="chat-card-note" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
