// Asks once for the date of birth of an account made before sign-up asked for it.

import { api, fields, type User } from "../account-api.ts";
import { today } from "../today.ts";
import { FormError, useAttempt } from "./useAttempt.tsx";

export function BirthDatePrompt({ onUser }: { onUser: (user: User) => void }) {
  const [error, attempt] = useAttempt();
  return (
    <form
      className="panel"
      aria-labelledby="birth-date-title"
      onSubmit={(event) => {
        event.preventDefault();
        const body = fields(event.currentTarget);
        void attempt(async () => onUser(await api<User>("PUT", "/api/me/birth-date", body)));
      }}
    >
      <h2 id="birth-date-title">Date of birth</h2>
      <p className="hint">
        We ask for it once, so content for adults can be limited to adults. You must be 13 or older.
        We never show it to anyone.
      </p>
      <label>
        Date of birth{" "}
        <input name="birth_date" type="date" autoComplete="bday" max={today()} required />
      </label>
      <div className="actions">
        <button className="btn fill" type="submit">
          Save
        </button>
      </div>
      <FormError message={error} />
    </form>
  );
}
