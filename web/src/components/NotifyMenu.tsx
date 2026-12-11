// The bell beside Following: whether this channel going live shows in the notification bell.
// All or off; off keeps it out of the bell entirely.
import "../styles/follow.css";
import { useFollows } from "./useFollows.ts";
import { useMenu } from "./useMenu.ts";

export function NotifyMenu({ broadcast, name }: { broadcast: string; name: string }) {
  const [{ channels }, store] = useFollows();
  const menu = useMenu();
  const on = channels.find((channel) => channel.broadcast === broadcast)?.notify !== false;
  const choose = (notify: boolean) => {
    menu.setOpen(false);
    menu.button.current?.focus();
    void store.setNotify(broadcast, notify);
  };
  return (
    <div className="follow-menu" ref={menu.root}>
      <button
        ref={menu.button}
        type="button"
        className="btn follow-button follow-bell"
        aria-label={`Notifications for ${name}: ${on ? "all" : "off"}`}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        onClick={() => menu.setOpen(!menu.open)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width="18" height="18">
          <path
            fill="currentColor"
            d="M12 22a2 2 0 0 0 2-2h-4a2 2 0 0 0 2 2zm6-6V11a6 6 0 0 0-4-5.7V4a2 2 0 0 0-4 0v1.3A6 6 0 0 0 6 11v5l-2 2v1h16v-1z"
          />
          {!on && <path stroke="currentColor" strokeWidth="2.4" d="M3 3l18 18" />}
        </svg>
      </button>
      {menu.open && (
        <div className="account-menu" role="menu" aria-label={`Notifications for ${name}`}>
          <button role="menuitemradio" aria-checked={on} type="button" onClick={() => choose(true)}>
            All notifications
          </button>
          <button
            role="menuitemradio"
            aria-checked={!on}
            type="button"
            onClick={() => choose(false)}
          >
            Off
          </button>
        </div>
      )}
    </div>
  );
}
