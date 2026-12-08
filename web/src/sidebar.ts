// The left sidebar's links. Browse has no page of its own yet (#237), so it opens the directory.

export interface SideLink {
  label: string;
  href: string;
  /** The path of the icon, drawn on a 24 px grid. */
  icon: string;
  current: boolean;
}

export function sideLinks(current: "directory" | undefined): SideLink[] {
  return [
    {
      label: "Home",
      href: "/directory.html",
      icon: "M4 11 12 4l8 7M6 10v9h4v-5h4v5h4v-9",
      current: false,
    },
    {
      label: "Browse",
      href: "/directory.html",
      icon: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
      current: current === "directory",
    },
  ];
}
