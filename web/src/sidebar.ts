// The left sidebar's links. Home is the home page (#241); Browse is the directory page (#237),
// sorted by viewers or recency.

export interface SideLink {
  label: string;
  href: string;
  /** The path of the icon, drawn on a 24 px grid. */
  icon: string;
  current: boolean;
}

export function sideLinks(current: "home" | "directory" | undefined): SideLink[] {
  return [
    {
      label: "Home",
      href: "/home.html",
      icon: "M4 11 12 4l8 7M6 10v9h4v-5h4v5h4v-9",
      current: current === "home",
    },
    {
      label: "Browse",
      href: "/directory.html",
      icon: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
      current: current === "directory",
    },
  ];
}
