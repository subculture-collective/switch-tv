// What the viewer should hear about a follow: why a change was refused, and Undo for a few
// seconds after an unfollow. One of these sits in the shell, so every page has it.
import { useEffect } from "react";
import "../styles/follow.css";
import { useFollows } from "./useFollows.ts";

const messageMs = 8000;

export function FollowNotice() {
  const [{ message, undo }, store] = useFollows();
  const until = undo?.until;
  useEffect(() => {
    if (until === undefined) return;
    const timer = setTimeout(store.dismiss, Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until, store]);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(store.dismiss, messageMs);
    return () => clearTimeout(timer);
  }, [message, store]);
  return (
    <div className="follow-notice" aria-live="polite">
      {message && (
        <p className="follow-error" role="alert">
          <span>{message}</span>
          <button type="button" className="btn" onClick={store.dismiss}>
            Dismiss
          </button>
        </p>
      )}
      {undo && (
        <p>
          <span>Unfollowed {undo.channel.name}.</span>
          <button type="button" className="btn" onClick={() => void store.undo()}>
            Undo
          </button>
        </p>
      )}
    </div>
  );
}
