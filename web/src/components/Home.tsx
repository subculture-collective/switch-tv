// The home page: the live channels first, then the recent recordings and the top clips. No stream
// is featured, because usually nobody is live. Each row loads, and fails, on its own.

import "../styles/directory.css";
import "../styles/home.css";
import { LiveRow } from "./home/LiveRow.tsx";
import { ClipsRow, RecordingsRow } from "./home/PastRows.tsx";
import { Shell } from "./Shell.tsx";

export function Home() {
  return (
    <Shell current="home" sidebar>
      <h1>Home</h1>
      <p>
        <a href="/account.html">Sign in or sign up</a> to chat. Watching needs no account.
      </p>
      <LiveRow />
      <RecordingsRow />
      <ClipsRow />
    </Shell>
  );
}
