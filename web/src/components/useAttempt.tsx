// Runs an action and keeps its error, to show beside the form or section that made it.

import { useCallback, useState } from "react";
import { messageOf } from "../account-api.ts";

export function useAttempt() {
  const [error, setError] = useState<string>();
  const attempt = useCallback(async (action: () => Promise<void>) => {
    setError(undefined);
    try {
      await action();
    } catch (failure) {
      setError(messageOf(failure));
    }
  }, []);
  return [error, attempt] as const;
}

/** An error from the API, next to what caused it. */
export function FormError({ message }: { message: string | undefined }) {
  return message ? (
    <p role="alert" className="error">
      {message}
    </p>
  ) : null;
}
