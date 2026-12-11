// Sign up, sign in with a password or a passkey, reset a password, manage passkeys, and for
// streamers make a stream key and manage their channel's info and emotes. It calls the control plane's /api on the same origin; see
// control/README.md.

import { useEffect, useState } from "react";
import {
  ApiError,
  api,
  emailLink,
  messageOf,
  needsSecondFactor,
  type SignInReply,
  type User,
} from "../account-api.ts";
import "../styles/account.css";
import { channelOf } from "../emotes.ts";
import { followStore } from "../follow-store.ts";
import { sessionChanged } from "../viewer.ts";
import { ResetForm, SecondFactorForm, SignedOutForms } from "./AccountForms.tsx";
import { BirthDatePrompt } from "./BirthDatePrompt.tsx";
import { ChannelInfoSection } from "./ChannelInfo.tsx";
import { EmotesSection } from "./Emotes.tsx";
import { Passkeys } from "./Passkeys.tsx";
import { Preferences } from "./Preferences.tsx";
import { Profile } from "./Profile.tsx";
import { Sessions } from "./Sessions.tsx";
import { Shell } from "./Shell.tsx";
import { StreamKeySection } from "./StreamKey.tsx";
import { TwoFactor } from "./TwoFactor.tsx";

type Session =
  | { kind: "loading" }
  | { kind: "signedOut" }
  | { kind: "reset" }
  // A password or link was accepted; the account's two-factor code is still needed.
  | { kind: "twoFactor"; challenge: string }
  // The page could not reach the server, so it cannot tell.
  | { kind: "failed" }
  | { kind: "signedIn"; user: User };

type Start = Exclude<Session, { kind: "loading" }> & { status: string };

/** After a sign-in, goes back to the page where the viewer pressed Follow, if they did. */
function backToFollow(): void {
  const back = followStore().pendingPath();
  if (back) location.assign(back);
}

/** What the page shows first: an emailed link is followed, otherwise the session decides. */
async function start(): Promise<Start> {
  const link = emailLink(location.hash);
  if (link.kind === "verify") {
    // The token leaves the address bar once used.
    history.replaceState(null, "", location.pathname);
    try {
      const reply = await api<SignInReply>("POST", "/api/auth/verify-email", {
        token: link.token,
      });
      if (needsSecondFactor(reply)) {
        return { kind: "twoFactor", challenge: reply.challenge, status: twoFactorStatus };
      }
      backToFollow();
      return { kind: "signedIn", user: reply, status: signedInAs(reply) };
    } catch (error) {
      return { kind: "signedOut", status: messageOf(error) };
    }
  }
  if (link.kind === "email") {
    try {
      const user = await api<User>("POST", "/api/me/email/confirm", { token: link.token });
      history.replaceState(null, "", location.pathname);
      return { kind: "signedIn", user, status: `email address changed to ${user.email}` };
    } catch (error) {
      // Signed out, the link is kept: it works once the owner signs in and opens it again.
      if (error instanceof ApiError && error.status === 401) {
        return { kind: "signedOut", status: "sign in, then open the link in your email again" };
      }
      history.replaceState(null, "", location.pathname);
      const reason = messageOf(error);
      try {
        const user = await api<User>("GET", "/api/me");
        return { kind: "signedIn", user, status: reason };
      } catch {
        return { kind: "signedOut", status: reason };
      }
    }
  }
  if (link.kind === "reset") return { kind: "reset", status: "choose a new password" };
  try {
    const user = await api<User>("GET", "/api/me");
    return { kind: "signedIn", user, status: signedInAs(user) };
  } catch (error) {
    if (error instanceof ApiError) return { kind: "signedOut", status: "signed out" };
    return { kind: "failed", status: messageOf(error) };
  }
}

// An emailed token works once, and React StrictMode runs an effect twice while developing, so
// every run shares the one start.
let started: Promise<Start> | undefined;

const signedInAs = (user: User) => `signed in as ${user.name} (${user.role})`;
const twoFactorStatus = "enter your two-factor code";

export function Account() {
  const [session, setSession] = useState<Session>({ kind: "loading" });
  const [status, setStatus] = useState("loading");

  useEffect(() => {
    let current = true;
    started ??= start();
    void started.then(({ status, ...first }) => {
      if (!current) return;
      setSession(first);
      setStatus(status);
    });
    return () => {
      current = false;
    };
  }, []);

  const signedIn = (user: User) => {
    setSession({ kind: "signedIn", user });
    setStatus(signedInAs(user));
    window.dispatchEvent(new Event(sessionChanged));
    backToFollow();
  };
  const challenged = (challenge: string) => {
    setSession({ kind: "twoFactor", challenge });
    setStatus(twoFactorStatus);
  };

  return (
    <Shell current="account">
      <div className="account">
        <h1>Account</h1>
        <p role="status" className="status">
          {status}
        </p>
        {session.kind !== "loading" && <Preferences />}
        {session.kind === "signedOut" && (
          <SignedOutForms onSignedIn={signedIn} onChallenge={challenged} onStatus={setStatus} />
        )}
        {session.kind === "reset" && <ResetForm onSignedIn={signedIn} onChallenge={challenged} />}
        {session.kind === "twoFactor" && (
          <SecondFactorForm
            challenge={session.challenge}
            onSignedIn={signedIn}
            onCancel={() => {
              setSession({ kind: "signedOut" });
              setStatus("signed out");
            }}
          />
        )}
        {session.kind === "signedIn" && (
          <>
            {session.user.needs_birth_date && (
              <BirthDatePrompt onUser={(user) => setSession({ kind: "signedIn", user })} />
            )}
            <Profile
              user={session.user}
              onUser={(user) => {
                setSession({ kind: "signedIn", user });
                setStatus(signedInAs(user));
                window.dispatchEvent(new Event(sessionChanged));
              }}
              onStatus={setStatus}
            />
            {(session.user.role === "streamer" || session.user.role === "admin") && (
              <>
                <StreamKeySection onUser={(user) => setSession({ kind: "signedIn", user })} />
                <ChannelInfoSection channel={channelOf(session.user.name)} />
                <EmotesSection channel={channelOf(session.user.name)} />
              </>
            )}
            <TwoFactor onStatus={setStatus} />
            <Sessions />
            <Passkeys
              onSignedOut={() => {
                setSession({ kind: "signedOut" });
                setStatus("signed out");
                window.dispatchEvent(new Event(sessionChanged));
              }}
            />
          </>
        )}
      </div>
    </Shell>
  );
}
