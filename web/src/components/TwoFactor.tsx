// Two-factor sign-in with an authenticator app (#304): turn it on with a QR code and a
// confirming code, see the backup codes once, make new ones, and turn it off.

import { type FormEvent, useCallback, useEffect, useState } from "react";
import {
  api,
  fields,
  groupSecret,
  type TwoFactorSetup,
  type TwoFactorStatus,
} from "../account-api.ts";
import { secret } from "./secret.ts";
import { FormError, useAttempt } from "./useAttempt.tsx";

type Step =
  | { kind: "idle" }
  // The secret is made; a code from the app turns it on.
  | { kind: "scan"; setup: TwoFactorSetup }
  // Shown once, after turning on or making new codes.
  | { kind: "codes"; codes: string[] };

export function TwoFactor({ onStatus }: { onStatus: (status: string) => void }) {
  const [status, setStatus] = useState<TwoFactorStatus>();
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [error, attempt] = useAttempt();

  const load = useCallback(async () => {
    setStatus(await api<TwoFactorStatus>("GET", "/api/me/two-factor"));
  }, []);
  useEffect(() => {
    void attempt(load);
  }, [attempt, load]);

  // Each form submits its named fields, then clears them: passwords and codes do not linger.
  const submit =
    (action: (body: Record<string, string>) => Promise<void>) =>
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const form = event.currentTarget;
      const body = fields(form);
      void attempt(async () => {
        await action(body);
        form.reset();
      });
    };

  const begin = submit(async (body) => {
    setStep({
      kind: "scan",
      setup: await api<TwoFactorSetup>("POST", "/api/me/two-factor/setup", body),
    });
  });
  const confirm = submit(async (body) => {
    const { backup_codes } = await api<{ backup_codes: string[] }>(
      "POST",
      "/api/me/two-factor/confirm",
      body,
    );
    setStep({ kind: "codes", codes: backup_codes });
    onStatus("two-factor is on; your other sessions were signed out");
    await load();
  });
  const newCodes = submit(async (body) => {
    const { backup_codes } = await api<{ backup_codes: string[] }>(
      "POST",
      "/api/me/two-factor/backup-codes",
      body,
    );
    setStep({ kind: "codes", codes: backup_codes });
    await load();
  });
  const disable = submit(async (body) => {
    await api("POST", "/api/me/two-factor/disable", body);
    setStep({ kind: "idle" });
    onStatus("two-factor is off");
    await load();
  });

  return (
    <section className="panel" aria-labelledby="two-factor-title">
      <h2 id="two-factor-title">Two-factor sign-in</h2>
      {status && !status.available && !status.enabled && (
        <p>Two-factor sign-in is not available on this server yet.</p>
      )}
      {status?.available && !status.enabled && step.kind === "idle" && (
        <form onSubmit={begin}>
          <p>
            After your password, also ask for a code from an authenticator app. Signing in with a
            passkey does not need the code.
          </p>
          <label>
            Current password{" "}
            <input name="password" type="password" autoComplete="current-password" required />
          </label>
          <div className="actions">
            <button className="btn fill" type="submit">
              Set up two-factor
            </button>
          </div>
        </form>
      )}
      {step.kind === "scan" && (
        <form onSubmit={confirm}>
          <p>Scan this code with your authenticator app, then enter the code it shows.</p>
          <img {...secret("qr")} src={step.setup.qr} alt="QR code for your authenticator app" />
          <p>
            Or enter this key by hand:{" "}
            <code id="two-factor-secret" {...secret()}>
              {groupSecret(step.setup.secret)}
            </code>
          </p>
          <label>
            Code from the app{" "}
            <input
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9 ]{6,7}"
              required
            />
          </label>
          <div className="actions">
            <button className="btn fill" type="submit">
              Turn on two-factor
            </button>
            <button className="btn" type="button" onClick={() => setStep({ kind: "idle" })}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {step.kind === "codes" && (
        <div>
          <p>
            Your backup codes. Each works once, in place of a code from the app. Save them somewhere
            safe now: they are not shown again.
          </p>
          <ul id="backup-codes" {...secret("backup-codes")}>
            {step.codes.map((code) => (
              <li key={code}>
                <code>{code}</code>
              </li>
            ))}
          </ul>
          <div className="actions">
            <button className="btn fill" type="button" onClick={() => setStep({ kind: "idle" })}>
              I saved these codes
            </button>
          </div>
        </div>
      )}
      {status?.enabled && step.kind === "idle" && (
        <>
          <p>Two-factor is on. {status.backup_codes_left} of 10 backup codes left.</p>
          <form onSubmit={newCodes} aria-label="New backup codes">
            <label>
              Code from the app or a backup code{" "}
              <input name="code" autoComplete="one-time-code" required />
            </label>
            <div className="actions">
              <button className="btn" type="submit">
                Make new backup codes
              </button>
            </div>
          </form>
          <form onSubmit={disable} aria-label="Turn off two-factor">
            <label>
              Current password{" "}
              <input name="password" type="password" autoComplete="current-password" required />
            </label>
            <label>
              Code from the app or a backup code{" "}
              <input name="code" autoComplete="one-time-code" required />
            </label>
            <div className="actions">
              <button className="btn" type="submit">
                Turn off two-factor
              </button>
            </div>
          </form>
        </>
      )}
      <FormError message={error} />
    </section>
  );
}
