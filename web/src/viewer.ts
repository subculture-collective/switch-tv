// Who is signed in, for the top bar: the account's name and role from /api/me, or nobody.
import { api, type User } from "./account-api.ts";

/** Pages tell the top bar to ask again after they sign someone in or out. */
export const sessionChanged = "zaal-session-changed";

/** The signed-in account, or null when signed out or when the control plane cannot be reached. */
export async function loadViewer(): Promise<User | null> {
  try {
    return await api<User>("GET", "/api/me");
  } catch {
    return null;
  }
}

/** The first letter of the name, upper case, for the avatar. */
export function initialOf(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}
