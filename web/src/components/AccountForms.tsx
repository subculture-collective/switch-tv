// The forms of a signed-out visitor: sign in with a password or a passkey, sign up, ask for a
// reset link, and choose a new password from one.

import { useEffect, useState } from "react";
import { api, type Challenge, fields, type User } from "../account-api.ts";
import { today } from "../today.ts";
import { FormError, useAttempt } from "./useAttempt.tsx";

interface Props {
  onSignedIn: (user: User) => void;
}

export function SignedOutForms({
  onSignedIn,
  onStatus,
}: Props & { onStatus: (status: string) => void }) {
  return (
    <>
      <SignIn onSignedIn={onSignedIn} />
      <SignUp onStatus={onStatus} />
      <ResetRequest onStatus={onStatus} />
    </>
  );
}

function SignIn({ onSignedIn }: Props) {
  const [error, attempt] = useAttempt();

  const passkey = () =>
    attempt(async () => {
      const { challenge_id, options } = await api<Challenge<PublicKeyCredentialRequestOptionsJSON>>(
        "POST",
        "/api/auth/passkey/begin",
      );
      const credential = await navigator.credentials.get({
        publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options.publicKey),
      });
      if (!(credential instanceof PublicKeyCredential)) throw new Error("no passkey was chosen");
      onSignedIn(
        await api<User>("POST", "/api/auth/passkey/finish", {
          challenge_id,
          credential: credential.toJSON(),
        }),
      );
    });

  return (
    <form
      className="panel"
      aria-labelledby="sign-in-title"
      onSubmit={(event) => {
        event.preventDefault();
        const body = fields(event.currentTarget);
        void attempt(async () => onSignedIn(await api<User>("POST", "/api/auth/sign-in", body)));
      }}
    >
      <h2 id="sign-in-title">Sign in</h2>
      <label>
        Email or username{" "}
        <input name="email" type="text" autoComplete="username webauthn" required />
      </label>
      <label>
        Password <input name="password" type="password" autoComplete="current-password" required />
      </label>
      <div className="actions">
        <button className="btn fill" type="submit">
          Sign in
        </button>
        <button className="btn" type="button" onClick={passkey}>
          Sign in with a passkey
        </button>
      </div>
      <FormError message={error} />
    </form>
  );
}

const NAME_PATTERN = /^[A-Za-z0-9_]{3,25}$/;

/** Asks, a moment after typing stops, whether a name is free; stale answers are dropped. */
function useNameCheck(name: string) {
  const [state, setState] = useState<"idle" | "checking" | "free" | "taken">("idle");
  useEffect(() => {
    if (!NAME_PATTERN.test(name)) {
      setState("idle");
      return;
    }
    setState("checking");
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/auth/name-available?${new URLSearchParams({ name })}`, {
          signal: controller.signal,
        });
        const reply = await response.json();
        setState(response.ok ? (reply.available ? "free" : "taken") : "idle");
      } catch {
        // The check is a help; submitting still reports a taken name.
        if (!controller.signal.aborted) setState("idle");
      }
    }, 400);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [name]);
  return state;
}

function SignUp({ onStatus }: { onStatus: (status: string) => void }) {
  const [error, attempt] = useAttempt();
  const [name, setName] = useState("");
  const nameState = useNameCheck(name);
  return (
    <form
      className="panel"
      aria-labelledby="sign-up-title"
      onSubmit={(event) => {
        event.preventDefault();
        const body = fields(event.currentTarget);
        void attempt(async () => {
          await api("POST", "/api/auth/sign-up", body);
          onStatus("check your email for a link to confirm your address");
        });
      }}
    >
      <h2 id="sign-up-title">Sign up</h2>
      <label>
        Email <input name="email" type="email" autoComplete="email" required />
      </label>
      <label>
        Name{" "}
        <input
          name="name"
          autoComplete="nickname"
          pattern="[A-Za-z0-9_]{3,25}"
          value={name}
          onChange={(event) => setName(event.target.value)}
          aria-describedby="name-check"
          required
        />
      </label>
      <p id="name-check" aria-live="polite" hidden={nameState === "idle"}>
        {nameState === "checking" && "Checking the name..."}
        {nameState === "free" && "That name is free."}
        {nameState === "taken" && "That name is taken."}
      </p>
      <label>
        Date of birth{" "}
        <input name="birth_date" type="date" autoComplete="bday" max={today()} required />
      </label>
      <p className="hint">You must be 13 or older. We never show your date of birth.</p>
      <label>
        Password{" "}
        <input
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={12}
          maxLength={128}
          required
        />
      </label>
      <div className="actions">
        <button className="btn fill" type="submit">
          Sign up
        </button>
      </div>
      <FormError message={error} />
    </form>
  );
}

function ResetRequest({ onStatus }: { onStatus: (status: string) => void }) {
  const [error, attempt] = useAttempt();
  return (
    <form
      className="panel"
      aria-labelledby="reset-request-title"
      onSubmit={(event) => {
        event.preventDefault();
        const body = fields(event.currentTarget);
        void attempt(async () => {
          await api("POST", "/api/auth/password-reset", body);
          onStatus("if that address has an account, we emailed it a reset link");
        });
      }}
    >
      <h2 id="reset-request-title">Forgot your password?</h2>
      <label>
        Email <input name="email" type="email" autoComplete="email" required />
      </label>
      <div className="actions">
        <button className="btn fill" type="submit">
          Send a reset link
        </button>
      </div>
      <FormError message={error} />
    </form>
  );
}

/** Opened from the emailed link, whose token is in the address bar's fragment. */
export function ResetForm({ onSignedIn }: Props) {
  const [error, attempt] = useAttempt();
  return (
    <form
      className="panel"
      aria-labelledby="reset-title"
      onSubmit={(event) => {
        event.preventDefault();
        const token = new URLSearchParams(location.hash.slice(1)).get("reset");
        const body = fields(event.currentTarget);
        void attempt(async () => {
          const user = await api<User>("POST", "/api/auth/password-reset/confirm", {
            token,
            ...body,
          });
          history.replaceState(null, "", location.pathname);
          onSignedIn(user);
        });
      }}
    >
      <h2 id="reset-title">Choose a new password</h2>
      <label>
        New password{" "}
        <input
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={12}
          maxLength={128}
          required
        />
      </label>
      <div className="actions">
        <button className="btn fill" type="submit">
          Set password
        </button>
      </div>
      <FormError message={error} />
    </form>
  );
}
