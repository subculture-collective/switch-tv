// A signed-in account's passkeys, and the way out: add a passkey, remove one, sign out.

import { useCallback, useEffect, useState } from "react";
import { api, type Challenge, type Passkey } from "../account-api.ts";
import { FormError, useAttempt } from "./useAttempt.tsx";

export function Passkeys({ onSignedOut }: { onSignedOut: () => void }) {
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [error, attempt] = useAttempt();

  const load = useCallback(async () => {
    setPasskeys((await api<{ passkeys: Passkey[] }>("GET", "/api/passkeys")).passkeys);
  }, []);
  useEffect(() => {
    void attempt(load);
  }, [attempt, load]);

  const add = () =>
    attempt(async () => {
      const { challenge_id, options } = await api<
        Challenge<PublicKeyCredentialCreationOptionsJSON>
      >("POST", "/api/passkeys/register/begin");
      const credential = await navigator.credentials.create({
        publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey),
      });
      if (!(credential instanceof PublicKeyCredential)) throw new Error("no passkey was created");
      await api("POST", "/api/passkeys/register/finish", {
        challenge_id,
        name: `Passkey on ${navigator.platform || "this device"}`,
        credential: credential.toJSON(),
      });
      await load();
    });

  const remove = (id: string) =>
    attempt(async () => {
      await api("DELETE", `/api/passkeys/${id}`);
      await load();
    });

  const signOut = () =>
    attempt(async () => {
      await api("POST", "/api/auth/sign-out");
      onSignedOut();
    });

  return (
    <section className="panel" aria-labelledby="passkeys-title">
      <h2 id="passkeys-title">Passkeys</h2>
      {passkeys.length > 0 && (
        <ul id="passkeys" className="passkeys">
          {passkeys.map((key) => (
            <li key={key.id}>
              {key.name}, added {new Date(key.created_at).toLocaleDateString()}{" "}
              <button className="btn" type="button" onClick={() => remove(key.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        <button className="btn fill" type="button" onClick={add}>
          Add a passkey
        </button>
        <button className="btn" type="button" onClick={signOut}>
          Sign out
        </button>
      </div>
      <FormError message={error} />
    </section>
  );
}
