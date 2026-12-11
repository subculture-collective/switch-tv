// The frame of every React page: the Zaal header with the theme picker, the page, and the
// footer. Brand tokens and fonts come from styles/zaal.css (studio/brands/zaal).

import { type ReactNode, useEffect, useState } from "react";
import "../styles/zaal.css";
import {
  choose,
  onSystemChange,
  shownTheme,
  storedChoice,
  type Theme,
  type ThemeChoice,
  themeChanged,
  themeChoices,
} from "../theme.ts";
import { AccountMenu } from "./AccountMenu.tsx";
import { FollowNotice } from "./FollowNotice.tsx";
import markDark from "./marks/mark-dark.svg";
import markPrimary from "./marks/mark-primary.svg";
import markViolet from "./marks/mark-violet.svg";
import { NotificationBell } from "./NotificationBell.tsx";
import { SearchBox } from "./SearchBox.tsx";
import { SideBar } from "./SideBar.tsx";
import { useMenu } from "./useMenu.ts";

const marks: Record<Theme, string> = { light: markPrimary, dark: markDark, violet: markViolet };
const labels: Record<ThemeChoice, string> = {
  system: "Auto",
  light: "Light",
  dark: "Dark",
  violet: "Violet",
};

export type Section = "home" | "directory" | "following" | "account";

export function Shell({
  current,
  app = false,
  sidebar = false,
  children,
}: {
  current?: Section;
  /** The page fills the window under the header, with no footer, as the watch page does. */
  app?: boolean;
  /** Home, Browse and the live channels on the left. Ignored with `app`, whose page has its own rail. */
  sidebar?: boolean;
  children: ReactNode;
}) {
  const [choice, setChoice] = useState<ThemeChoice>(storedChoice);
  const [, redraw] = useState(0);
  // The links' menu, on a phone.
  const menu = useMenu();
  useEffect(() => onSystemChange(() => redraw((n) => n + 1)), []);
  useEffect(() => {
    const follow = () => setChoice(storedChoice());
    window.addEventListener(themeChanged, follow);
    return () => window.removeEventListener(themeChanged, follow);
  }, []);
  const pick = (next: ThemeChoice) => {
    choose(next);
    setChoice(next);
  };

  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="shell-bar">
        <a className="brand" href="/home.html">
          <img src={marks[shownTheme(choice)]} alt="" width="36" height="36" />
          <span className="brand-name">ZAAL</span>
        </a>
        <div className="shell-menu" ref={menu.root}>
          <button
            ref={menu.button}
            type="button"
            className="shell-menu-button"
            aria-label="Menu"
            aria-expanded={menu.open}
            aria-controls="shell-nav"
            onClick={() => menu.setOpen(!menu.open)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width="20" height="20">
              <path stroke="currentColor" strokeWidth="2" d="M3 6h18M3 12h18M3 18h18" />
            </svg>
          </button>
          <nav
            id="shell-nav"
            className="shell-nav"
            aria-label="Main"
            data-open={menu.open || undefined}
          >
            <a href="/directory.html" aria-current={current === "directory" ? "page" : undefined}>
              Live channels
            </a>
            <a href="/following.html" aria-current={current === "following" ? "page" : undefined}>
              Following
            </a>
            <a href="/account.html" aria-current={current === "account" ? "page" : undefined}>
              Account
            </a>
            <a href="/">About Zaal</a>
          </nav>
        </div>
        <SearchBox />
        <select
          className="themes-compact"
          aria-label="Theme"
          value={choice}
          onChange={(event) => pick(event.currentTarget.value as ThemeChoice)}
        >
          {themeChoices.map((option) => (
            <option key={option} value={option}>
              {labels[option]}
            </option>
          ))}
        </select>
        <fieldset className="themes">
          <legend className="sr">Theme</legend>
          {themeChoices.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={option === choice}
              onClick={() => pick(option)}
            >
              {labels[option]}
            </button>
          ))}
        </fieldset>
        <NotificationBell />
        <AccountMenu />
      </header>
      {sidebar && !app ? (
        <div className="shell-body">
          <SideBar current={current === "home" || current === "directory" ? current : undefined} />
          <main id="main" className="shell-main">
            {children}
          </main>
        </div>
      ) : (
        <main id="main" className={app ? "shell-main app" : "shell-main"}>
          {children}
        </main>
      )}
      <FollowNotice />
      {!app && (
        <footer className="shell-footer">
          <a href="/docs/">Docs</a>
          <a href="https://github.com/subculture-collective/zaal">Source</a>
          <a href="https://subcult.tv/support">Support</a>
          <span>Zaal is free software under the GNU AGPL-3.0. A SUBCULT project.</span>
        </footer>
      )}
    </>
  );
}
