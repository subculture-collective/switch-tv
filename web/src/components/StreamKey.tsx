// A streamer's stream key. The key itself is only in the reply that makes it: it is shown until
// the streamer hides it, and then it is gone from the page.

import { useEffect, useState } from "react";
import { api, type StreamKey, type User } from "../account-api.ts";
import { secret } from "./secret.ts";
import { FormError, useAttempt } from "./useAttempt.tsx";

type KeyInfo = Omit<StreamKey, "key">;

export function StreamKeySection({ onUser }: { onUser: (user: User) => void }) {
  const [info, setInfo] = useState<KeyInfo>();
  const [newKey, setNewKey] = useState<string>();
  const [error, attempt] = useAttempt();

  useEffect(() => {
    void attempt(async () => setInfo(await api<StreamKey>("GET", "/api/stream-key")));
  }, [attempt]);

  const make = () =>
    attempt(async () => {
      const { key, ...made } = await api<StreamKey>("POST", "/api/stream-key");
      setInfo(made);
      setNewKey(key);
      onUser(await api<User>("GET", "/api/me"));
    });

  return (
    <section className="panel" aria-labelledby="stream-key-title">
      <h2 id="stream-key-title">Stream key</h2>
      {info && (
        <p>
          {info.created_at
            ? `Your key for ${info.broadcast} was made ${new Date(info.created_at).toLocaleString()}.`
            : `You have no stream key for ${info.broadcast} yet.`}
        </p>
      )}
      {newKey && (
        <>
          <label>
            New key, shown only now <input {...secret("mono")} readOnly value={newKey} />
          </label>
          <div className="actions">
            <button className="btn" type="button" onClick={() => setNewKey(undefined)}>
              Hide the key
            </button>
          </div>
        </>
      )}
      <p>
        Send the key as the SRT stream id, the WHIP bearer token or the RTMP stream key. Replacing
        it stops the old key at once.
      </p>
      <div className="actions">
        <button className="btn fill" type="button" onClick={make}>
          {info?.created_at ? "Replace the stream key" : "Make a stream key"}
        </button>
      </div>
      <FormError message={error} />
    </section>
  );
}
