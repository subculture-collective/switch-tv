// The top bar's account area: Log in and Sign up when signed out, an avatar menu when signed in.

import { useEffect, useRef, useState } from "react";
import { api, type User } from "../account-api.ts";
import { broadcastOf, channelPage } from "../channel.ts";
import { initialOf, loadViewer, sessionChanged } from "../viewer.ts";

export function AccountMenu() {
  const [viewer, setViewer] = useState<User | null | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let current = true;
    const ask = () =>
      void loadViewer().then((user) => {
        if (current) setViewer(user);
      });
    ask();
    window.addEventListener(sessionChanged, ask);
    return () => {
      current = false;
      window.removeEventListener(sessionChanged, ask);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  if (viewer === undefined) return <div className="shell-account" aria-hidden="true" />;
  if (viewer === null) {
    return (
      <div className="shell-account">
        <a className="btn" href="/account.html">
          Log in
        </a>
        <a className="btn fill" href="/account.html">
          Sign up
        </a>
      </div>
    );
  }

  const logOut = async () => {
    await api("POST", "/api/auth/sign-out").catch(() => undefined);
    window.location.reload();
  };

  return (
    <div className="shell-account" ref={root}>
      <button
        ref={button}
        type="button"
        className="avatar"
        aria-label="Account menu"
        title={viewer.name}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {initialOf(viewer.name)}
      </button>
      {open && (
        <div className="account-menu" role="menu" aria-label="Account">
          <a role="menuitem" href={channelPage(broadcastOf(viewer.name))}>
            Your channel
          </a>
          <a role="menuitem" href="/account.html">
            Settings
          </a>
          <button role="menuitem" type="button" onClick={() => void logOut()}>
            Log out
          </button>
        </div>
      )}
    </div>
  );
}
