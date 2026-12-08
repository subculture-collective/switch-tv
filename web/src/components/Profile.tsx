// A signed-in account's profile (#299): change the name, the password and the email address.
// A new address takes effect only once the link sent to it is opened.

import { api, fields, type User } from "../account-api.ts";
import { FormError, useAttempt } from "./useAttempt.tsx";

interface Props {
  user: User;
  onUser: (user: User) => void;
  onStatus: (status: string) => void;
}

export function Profile({ user, onUser, onStatus }: Props) {
  return (
    <section className="profile" aria-label="Profile">
      <ChangeName user={user} onUser={onUser} />
      <ChangeEmail user={user} onStatus={onStatus} />
      <ChangePassword onStatus={onStatus} />
    </section>
  );
}

function ChangeName({ user, onUser }: Pick<Props, "user" | "onUser">) {
  const [error, attempt] = useAttempt();
  const locked = user.role === "streamer" || user.role === "admin";
  return (
    <form
      className="panel"
      aria-labelledby="change-name-title"
      onSubmit={(event) => {
        event.preventDefault();
        const body = fields(event.currentTarget);
        void attempt(async () => onUser(await api<User>("PUT", "/api/me/name", body)));
      }}
    >
      <h2 id="change-name-title">Name</h2>
      {locked && <p>Your channel is named after your account, so it cannot be renamed.</p>}
      <label>
        Name{" "}
        <input
          name="name"
          autoComplete="nickname"
          pattern="[A-Za-z0-9_]{3,25}"
          defaultValue={user.name}
          key={user.name}
          disabled={locked}
          required
        />
      </label>
      <div className="actions">
        <button className="btn fill" type="submit" disabled={locked}>
          Change name
        </button>
      </div>
      <FormError message={error} />
    </form>
  );
}

function ChangeEmail({ user, onStatus }: Pick<Props, "user" | "onStatus">) {
  const [error, attempt] = useAttempt();
  return (
    <form
      className="panel"
      aria-labelledby="change-email-title"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const body = fields(form);
        void attempt(async () => {
          await api("POST", "/api/me/email", body);
          form.reset();
          onStatus(`we sent a link to ${body.email}; your address changes when you open it`);
        });
      }}
    >
      <h2 id="change-email-title">Email address</h2>
      <p>Now {user.email}.</p>
      <label>
        New email <input name="email" type="email" autoComplete="email" required />
      </label>
      <label>
        Current password{" "}
        <input name="password" type="password" autoComplete="current-password" required />
      </label>
      <div className="actions">
        <button className="btn fill" type="submit">
          Send a confirmation link
        </button>
      </div>
      <FormError message={error} />
    </form>
  );
}

function ChangePassword({ onStatus }: Pick<Props, "onStatus">) {
  const [error, attempt] = useAttempt();
  return (
    <form
      className="panel"
      aria-labelledby="change-password-title"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const body = fields(form);
        void attempt(async () => {
          await api("PUT", "/api/me/password", {
            current_password: body.current_password,
            password: body.password,
          });
          form.reset();
          onStatus("password changed; your other sessions have ended");
        });
      }}
    >
      <h2 id="change-password-title">Password</h2>
      <label>
        Current password{" "}
        <input name="current_password" type="password" autoComplete="current-password" required />
      </label>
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
          Change password
        </button>
      </div>
      <FormError message={error} />
    </form>
  );
}
