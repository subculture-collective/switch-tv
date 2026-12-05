// The account page: sign up, sign in with a password or a passkey, reset a password, manage
// passkeys, and for streamers make a stream key. It calls the control plane's /api on the same
// origin; see control/README.md.

// A module, so its names do not clash with globals such as window.status.
export {};

interface User {
  name: string;
  role: string;
}

interface Passkey {
  id: string;
  name: string;
  created_at: string;
}

interface StreamKey {
  broadcast: string;
  created_at: string | null;
  // Only in the reply that made the key.
  key?: string;
}

interface Challenge<T> {
  challenge_id: string;
  options: { publicKey: T };
}

function element<T extends Element>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`account page has no ${selector}`);
  return found;
}

const status = element<HTMLElement>("#status");
const signedOut = element<HTMLElement>("#signed-out");
const signedIn = element<HTMLElement>("#signed-in");
const resetForm = element<HTMLFormElement>("#reset");
const passkeyList = element<HTMLUListElement>("#passkeys");
const streamKey = element<HTMLElement>("#stream-key");
const streamKeyStatus = element<HTMLElement>("#stream-key-status");
const streamKeyNew = element<HTMLElement>("#stream-key-new");
const streamKeyValue = element<HTMLInputElement>("#stream-key-value");
const makeStreamKey = element<HTMLButtonElement>("#make-stream-key");

class ApiError extends Error {}

/** Calls the API and returns the JSON reply, or throws the server's message. */
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const reply = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(reply.error ?? `${response.status} ${response.statusText}`);
  return reply as T;
}

function fields(form: HTMLFormElement): Record<string, string> {
  return Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, String(v)]));
}

/** Runs an action and shows its error in the status line. */
async function attempt(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error);
  }
}

/** Shows a streamer's key: when it was made, and the key itself only right after making it. */
async function showStreamKey(user: User, made?: StreamKey): Promise<void> {
  streamKey.hidden = user.role !== "streamer" && user.role !== "admin";
  if (streamKey.hidden) return;
  const info = made ?? (await api<StreamKey>("GET", "/api/stream-key"));
  streamKeyStatus.textContent = info.created_at
    ? `Your key for ${info.broadcast} was made ${new Date(info.created_at).toLocaleString()}.`
    : `You have no stream key for ${info.broadcast} yet.`;
  streamKeyValue.value = info.key ?? "";
  streamKeyNew.hidden = !info.key;
  makeStreamKey.textContent = info.created_at ? "Replace the stream key" : "Make a stream key";
}

async function showSignedIn(user: User): Promise<void> {
  status.textContent = `signed in as ${user.name} (${user.role})`;
  signedOut.hidden = true;
  resetForm.hidden = true;
  signedIn.hidden = false;
  await showStreamKey(user);
  const { passkeys } = await api<{ passkeys: Passkey[] }>("GET", "/api/passkeys");
  passkeyList.replaceChildren(
    ...passkeys.map((key) => {
      const item = document.createElement("li");
      item.textContent = `${key.name}, added ${new Date(key.created_at).toLocaleDateString()} `;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove";
      remove.addEventListener("click", () =>
        attempt(async () => {
          await api("DELETE", `/api/passkeys/${key.id}`);
          await showSignedIn(user);
        }),
      );
      item.append(remove);
      return item;
    }),
  );
}

function showSignedOut(message: string): void {
  status.textContent = message;
  signedIn.hidden = true;
  streamKey.hidden = true;
  resetForm.hidden = true;
  signedOut.hidden = false;
}

element<HTMLFormElement>("#sign-in").addEventListener("submit", (event) => {
  event.preventDefault();
  attempt(async () =>
    showSignedIn(
      await api<User>("POST", "/api/auth/sign-in", fields(event.target as HTMLFormElement)),
    ),
  );
});

element<HTMLFormElement>("#sign-up").addEventListener("submit", (event) => {
  event.preventDefault();
  attempt(async () => {
    await api("POST", "/api/auth/sign-up", fields(event.target as HTMLFormElement));
    status.textContent = "check your email for a link to confirm your address";
  });
});

element<HTMLFormElement>("#reset-request").addEventListener("submit", (event) => {
  event.preventDefault();
  attempt(async () => {
    await api("POST", "/api/auth/password-reset", fields(event.target as HTMLFormElement));
    status.textContent = "if that address has an account, we emailed it a reset link";
  });
});

element("#passkey-sign-in").addEventListener("click", () =>
  attempt(async () => {
    const { challenge_id, options } = await api<Challenge<PublicKeyCredentialRequestOptionsJSON>>(
      "POST",
      "/api/auth/passkey/begin",
    );
    const credential = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options.publicKey),
    });
    if (!(credential instanceof PublicKeyCredential)) throw new Error("no passkey was chosen");
    await showSignedIn(
      await api<User>("POST", "/api/auth/passkey/finish", {
        challenge_id,
        credential: credential.toJSON(),
      }),
    );
  }),
);

element("#add-passkey").addEventListener("click", () =>
  attempt(async () => {
    const { challenge_id, options } = await api<Challenge<PublicKeyCredentialCreationOptionsJSON>>(
      "POST",
      "/api/passkeys/register/begin",
    );
    const credential = await navigator.credentials.create({
      publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey),
    });
    if (!(credential instanceof PublicKeyCredential)) throw new Error("no passkey was created");
    await api("POST", "/api/passkeys/register/finish", {
      challenge_id,
      name: `Passkey on ${navigator.platform || "this device"}`,
      credential: credential.toJSON(),
    });
    await showSignedIn(await api<User>("GET", "/api/me"));
  }),
);

makeStreamKey.addEventListener("click", () =>
  attempt(async () => {
    const made = await api<StreamKey>("POST", "/api/stream-key");
    await showStreamKey(await api<User>("GET", "/api/me"), made);
  }),
);

element("#sign-out").addEventListener("click", () =>
  attempt(async () => {
    await api("POST", "/api/auth/sign-out");
    showSignedOut("signed out");
  }),
);

resetForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const token = new URLSearchParams(location.hash.slice(1)).get("reset");
  attempt(async () => {
    const user = await api<User>("POST", "/api/auth/password-reset/confirm", {
      token,
      ...fields(resetForm),
    });
    history.replaceState(null, "", location.pathname);
    await showSignedIn(user);
  });
});

// Emailed links carry their token in the fragment, which browsers do not send to servers.
async function start(): Promise<void> {
  const link = new URLSearchParams(location.hash.slice(1));
  const verify = link.get("verify");
  if (verify) {
    history.replaceState(null, "", location.pathname);
    try {
      await showSignedIn(await api<User>("POST", "/api/auth/verify-email", { token: verify }));
    } catch (error) {
      showSignedOut(error instanceof Error ? error.message : String(error));
    }
    return;
  }
  if (link.has("reset")) {
    status.textContent = "choose a new password";
    signedOut.hidden = true;
    resetForm.hidden = false;
    return;
  }
  try {
    await showSignedIn(await api<User>("GET", "/api/me"));
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    showSignedOut("signed out");
  }
}

attempt(start);
