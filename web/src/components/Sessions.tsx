// A signed-in account's active sign-ins, with a way to end the others.

import { useCallback, useEffect, useState } from "react";
import { api, type SessionInfo } from "../account-api.ts";
import { FormError, useAttempt } from "./useAttempt.tsx";

export function Sessions() {
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [error, attempt] = useAttempt();

  const load = useCallback(async () => {
    setSessions((await api<{ sessions: SessionInfo[] }>("GET", "/api/me/sessions")).sessions);
  }, []);
  useEffect(() => {
    void attempt(load);
  }, [attempt, load]);

  const end = (id: string) =>
    attempt(async () => {
      await api("DELETE", `/api/me/sessions/${id}`);
      await load();
    });
  const endOthers = () =>
    attempt(async () => {
      await api("DELETE", "/api/me/sessions");
      await load();
    });

  return (
    <section className="panel" aria-labelledby="sessions-title">
      <h2 id="sessions-title">Active sessions</h2>
      <ul id="sessions" className="passkeys">
        {sessions.map((session) => (
          <li key={session.id}>
            <span>
              {session.device}
              {session.current && <strong> (this device)</strong>}, last used{" "}
              {new Date(session.last_used_at).toLocaleString()}
            </span>
            {!session.current && (
              <button className="btn" type="button" onClick={() => end(session.id)}>
                Sign out
              </button>
            )}
          </li>
        ))}
      </ul>
      {sessions.some((session) => !session.current) && (
        <div className="actions">
          <button className="btn" type="button" onClick={endOthers}>
            Sign out other sessions
          </button>
        </div>
      )}
      <FormError message={error} />
    </section>
  );
}
