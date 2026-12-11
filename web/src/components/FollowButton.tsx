// Follow on a channel's card, header and watch page. One click follows and shows at once;
// then it reads Following and opens a menu to unfollow, with a bell beside it for notifications. Signed out, it goes to sign in and
// follows after. A refusal and Undo show in FollowNotice.
import "../styles/follow.css";
import { isFollowing, type Seed } from "../follows.ts";
import { NotifyMenu } from "./NotifyMenu.tsx";
import { useFollows } from "./useFollows.ts";
import { useMenu } from "./useMenu.ts";

export function FollowButton({ channel, live = false }: { channel: Seed; live?: boolean }) {
  const [state, store] = useFollows();
  const menu = useMenu();
  const following = isFollowing(state.channels, channel.broadcast);
  // One button in both states, so keyboard focus stays on it when the click changes it.
  return (
    <div className="follow-actions">
      <div className="follow-menu" ref={menu.root}>
        <button
          ref={menu.button}
          type="button"
          className={following ? "btn follow-button" : "btn fill follow-button"}
          disabled={state.status === "loading"}
          aria-label={following ? `Following ${channel.name}` : `Follow ${channel.name}`}
          aria-haspopup={following ? "menu" : undefined}
          aria-expanded={following ? menu.open : undefined}
          onClick={() => {
            if (following) menu.setOpen(!menu.open);
            else void store.follow({ ...channel, live });
          }}
        >
          {following ? "Following" : "Follow"}
        </button>
        {following && menu.open && (
          <div className="account-menu" role="menu" aria-label={`Following ${channel.name}`}>
            <button
              role="menuitem"
              type="button"
              onClick={() => {
                menu.setOpen(false);
                void store.unfollow(channel.broadcast);
              }}
            >
              Unfollow
            </button>
          </div>
        )}
      </div>
      {following && <NotifyMenu broadcast={channel.broadcast} name={channel.name} />}
    </div>
  );
}
