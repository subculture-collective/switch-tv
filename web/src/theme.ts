// The viewer's theme: light, dark or Violet, or "system" to follow the browser's light or dark
// setting. Stored under the same key as the product site (site/app.js), so a choice made on
// either carries over. Pages apply it before first paint with the snippet in their <head>.

export type ThemeChoice = "system" | "light" | "dark" | "violet";
export type Theme = Exclude<ThemeChoice, "system">;

export const themeChoices: ThemeChoice[] = ["system", "light", "dark", "violet"];
const key = "zaal-theme";
/** Fired on window when a choice is saved, so a second picker on the page can follow. */
export const themeChanged = "zaal-theme-changed";
const dark = () => matchMedia("(prefers-color-scheme: dark)");

export function storedChoice(): ThemeChoice {
  try {
    const value = localStorage.getItem(key);
    return value === "light" || value === "dark" || value === "violet" ? value : "system";
  } catch {
    return "system";
  }
}

/** Saves and applies a choice. */
export function choose(choice: ThemeChoice): void {
  try {
    if (choice === "system") localStorage.removeItem(key);
    else localStorage.setItem(key, choice);
  } catch {
    // Without storage the choice lasts for this page only.
  }
  if (choice === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;
  window.dispatchEvent(new Event(themeChanged));
}

/** The theme on screen for a choice. */
export function shownTheme(choice: ThemeChoice): Theme {
  if (choice !== "system") return choice;
  return dark().matches ? "dark" : "light";
}

/** Calls back when the browser's light or dark setting changes; returns the unsubscribe. */
export function onSystemChange(callback: () => void): () => void {
  const query = dark();
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}
