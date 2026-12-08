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
  themeChoices,
} from "../theme.ts";
import { AccountMenu } from "./AccountMenu.tsx";
import markDark from "./marks/mark-dark.svg";
import markPrimary from "./marks/mark-primary.svg";
import markViolet from "./marks/mark-violet.svg";
import { SideBar } from "./SideBar.tsx";

const marks: Record<Theme, string> = { light: markPrimary, dark: markDark, violet: markViolet };
const labels: Record<ThemeChoice, string> = {
  system: "Auto",
  light: "Light",
  dark: "Dark",
  violet: "Violet",
};

export type Section = "directory" | "account";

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
  useEffect(() => onSystemChange(() => redraw((n) => n + 1)), []);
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
        <a className="brand" href="/directory.html">
          <img src={marks[shownTheme(choice)]} alt="" width="36" height="36" />
          <span className="brand-name">ZAAL</span>
        </a>
        <nav className="shell-nav" aria-label="Main">
          <a href="/directory.html" aria-current={current === "directory" ? "page" : undefined}>
            Live channels
          </a>
          <a href="/account.html" aria-current={current === "account" ? "page" : undefined}>
            Account
          </a>
          <a href="/">About Zaal</a>
        </nav>
        <search className="shell-search">
          <form action="/search.html" method="get">
            <label className="sr" htmlFor="shell-search-input">
              Search Zaal
            </label>
            <input
              id="shell-search-input"
              type="search"
              name="q"
              placeholder="Search"
              autoComplete="off"
              enterKeyHint="search"
            />
          </form>
        </search>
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
        <AccountMenu />
      </header>
      {sidebar && !app ? (
        <div className="shell-body">
          <SideBar current={current === "directory" ? current : undefined} />
          <main id="main" className="shell-main">
            {children}
          </main>
        </div>
      ) : (
        <main id="main" className={app ? "shell-main app" : "shell-main"}>
          {children}
        </main>
      )}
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
