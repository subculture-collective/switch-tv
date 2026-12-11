// The home page. Signed out: the live channels first, then the recent recordings and the top clips.
// Signed in, the followed channels that are live come first, then the other live ones, recommended
// by their viewers, and the followed channels' clips. No stream is featured, because usually nobody
// is live. Each row loads, and fails, on its own.

import { useEffect, useState } from "react";
import { broadcastOf } from "../channel.ts";
import { recommended } from "../follows.ts";
import { loadViewer } from "../viewer.ts";
import "../styles/directory.css";
import "../styles/home.css";
import { FollowedClipsRow, FollowedRow } from "./home/FollowedRows.tsx";
import { LiveRow } from "./home/LiveRow.tsx";
import { ClipsRow, RecordingsRow } from "./home/PastRows.tsx";
import { Shell } from "./Shell.tsx";
import { useFollows } from "./useFollows.ts";

export function Home() {
  const [{ status, channels }] = useFollows();
  const signedIn = status === "ready";
  const own = useOwnBroadcast(signedIn);
  return (
    <Shell current="home" sidebar>
      <h1>Home</h1>
      {status === "signedOut" && (
        <p>
          <a href="/account.html">Sign in or sign up</a> to chat. Watching needs no account.
        </p>
      )}
      {signedIn && <FollowedRow channels={channels} />}
      <LiveRow recommend={signedIn ? (live) => recommended(live, channels, own) : undefined} />
      {signedIn && <FollowedClipsRow channels={channels} />}
      <RecordingsRow />
      <ClipsRow />
    </Shell>
  );
}

/** The broadcast of the signed-in viewer, which is not recommended to them. */
function useOwnBroadcast(signedIn: boolean): string | undefined {
  const [own, setOwn] = useState<string>();
  useEffect(() => {
    if (!signedIn) return;
    let current = true;
    void loadViewer().then((user) => {
      if (current) setOwn(user ? broadcastOf(user.name) : undefined);
    });
    return () => {
      current = false;
    };
  }, [signedIn]);
  return own;
}
