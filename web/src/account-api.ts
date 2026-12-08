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

/** A correct password (or reset link) on an account with two-factor: a code is still needed. */
export interface TwoFactorChallenge {
  two_factor_required: true;
  // Short-lived and single-use; not a session.
  challenge: string;
}

/** What a password sign-in, a reset link and an email confirmation answer. */
export type SignInReply = User | TwoFactorChallenge;

export function needsSecondFactor(reply: SignInReply): reply is TwoFactorChallenge {
  return (reply as TwoFactorChallenge).two_factor_required === true;
}

export interface TwoFactorStatus {
  // False when the server has no key to store authenticator secrets with.
  available: boolean;
  enabled: boolean;
  backup_codes_left: number;
}

export interface TwoFactorSetup {
  secret: string;
  uri: string;
  // A data: URL of a PNG of the QR code.
  qr: string;
}

/** A secret in groups of four, easier to type into an authenticator app. */
export function groupSecret(secret: string): string {
  return secret.match(/.{1,4}/g)?.join(" ") ?? "";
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
