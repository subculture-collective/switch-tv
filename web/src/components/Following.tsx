// The channels the viewer follows: the live ones as cards with their category and viewers, then
// the offline ones with when they were last live. Signed out, a prompt to sign in.
import { channelPage } from "../channel.ts";
import { lastLiveText } from "../follows.ts";
import "../styles/directory.css";
import "../styles/follow.css";
import { Card } from "./Directory.tsx";
import { FollowButton } from "./FollowButton.tsx";
import { Shell } from "./Shell.tsx";
import { useFollows } from "./useFollows.ts";
import { initial } from "./watch/useLiveChannels.ts";

export function Following() {
  const [{ status, channels }] = useFollows();
  const live = channels.filter((channel) => channel.live);
  const offline = channels.filter((channel) => !channel.live);
  return (
    <Shell current="following" sidebar>
      <h1>Following</h1>
      {status === "loading" && (
        <p role="status" className="quiet">
          loading
        </p>
      )}
      {status === "signedOut" && (
        <p>
          <a href="/account.html">Log in or sign up</a> to follow channels and see them here.
        </p>
      )}
      {status === "ready" && channels.length === 0 && (
        <p>
          You do not follow any channels yet. <a href="/directory.html">Browse live channels</a> and
          press Follow.
        </p>
      )}
      {live.length > 0 && (
        <>
          <h2>Live now</h2>
          <ul className="cards" aria-label="Followed channels that are live">
            {live.map((channel) => (
              <Card
                key={channel.broadcast}
                channel={{ ...channel, started_at: channel.started_at ?? undefined }}
              />
            ))}
          </ul>
        </>
      )}
      {offline.length > 0 && (
        <>
          <h2>Offline</h2>
          <ul className="follow-rows" aria-label="Followed channels that are offline">
            {offline.map((channel) => (
              <li key={channel.broadcast}>
                <span className="badge" aria-hidden="true">
                  {initial(channel.name)}
                </span>
                <span className="follow-who">
                  <a className="channel" href={channelPage(channel.broadcast)}>
                    {channel.name}
                  </a>
                  <span className="quiet">{lastLiveText(channel.last_live_at, Date.now())}</span>
                </span>
                <FollowButton channel={channel} />
              </li>
            ))}
          </ul>
        </>
      )}
    </Shell>
  );
}
