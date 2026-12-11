// How the chat page connects: with a token for the signed-in account, or, without one, as a guest
// who can only read. See deploy/chat/README.md.
import { Centrifuge, UnauthorizedError } from "centrifuge";

/** Asks controld for a chat token for the signed-in account. */
const requestToken = () => fetch("/api/chat/token");

export interface Session {
  client: Centrifuge;
  /** The account's name; null for a guest. */
  name: string | null;
}

/** A guest's session, which asks for no token and so sends no login. */
export function guestSession(gatewayUrl: string): Session {
  return { client: new Centrifuge(gatewayUrl), name: null };
}

export async function openSession(gatewayUrl: string): Promise<Session> {
  const first = await requestToken().catch(() => null);
  // Signed out, or the control plane is not running.
  if (!first?.ok) return guestSession(gatewayUrl);
  const { token, name } = await first.json();
  const client = new Centrifuge(gatewayUrl, {
    token,
    // Runs shortly before each token expires.
    getToken: async () => {
      const response = await requestToken();
      if (response.status === 401) throw new UnauthorizedError("signed out");
      if (!response.ok) throw new Error(`chat token: ${response.status}`);
      return (await response.json()).token;
    },
  });
  return { client, name };
}

/** The signed-in account's name, for pages that read chat as a guest; null for a guest. */
export async function viewerName(): Promise<string | null> {
  const response = await requestToken().catch(() => null);
  return response?.ok ? (await response.json()).name : null;
}
