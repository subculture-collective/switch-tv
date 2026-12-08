// What the account page asks of the control plane's /api, on the same origin; see
// control/README.md.

export interface User {
  email: string;
  name: string;
  role: string;
  // True until the account has a date of birth (accounts made before it was asked).
  needs_birth_date?: boolean;
}

export interface Passkey {
  id: string;
  name: string;
  created_at: string;
}

export interface SessionInfo {
  // Opaque; not the session token.
  id: string;
  // A coarse label such as "Firefox on Linux".
  device: string;
  created_at: string;
  last_used_at: string;
  current: boolean;
}

export interface StreamKey {
  broadcast: string;
  created_at: string | null;
  // Only in the reply that made the key.
  key?: string;
}

export interface Challenge<T> {
  challenge_id: string;
  options: { publicKey: T };
}

/** The server answered, and refused. */
export class ApiError extends Error {
  status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** Calls the API and returns the JSON reply, or throws the server's message. */
export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const reply = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok)
    throw new ApiError(reply.error ?? `${response.status} ${response.statusText}`, response.status);
  return reply as T;
}

/** The text to show for a failed call. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The values of a form's named fields. */
export function fields(form: HTMLFormElement): Record<string, string> {
  return Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, String(v)]));
}

/** What an emailed link asks the page to do. Links carry their token in the fragment. */
export type EmailLink =
  | { kind: "verify"; token: string }
  | { kind: "email"; token: string }
  | { kind: "reset" }
  | { kind: "none" };

export function emailLink(hash: string): EmailLink {
  const link = new URLSearchParams(hash.slice(1));
  const verify = link.get("verify");
  if (verify) return { kind: "verify", token: verify };
  const email = link.get("email");
  if (email) return { kind: "email", token: email };
  if (link.has("reset")) return { kind: "reset" };
  return { kind: "none" };
}
