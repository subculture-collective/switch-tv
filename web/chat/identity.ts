// Who sent a message, as chatd stamps it: the name's colour and the role badges
// (control/chat/identity.go).

export type Badge = "streamer" | "moderator" | "admin";

export interface Identity {
  /** A colour's name; web/src/styles/zaal.css gives each theme its `--name-<color>`. */
  color: string;
  badges: readonly Badge[];
}

/** Each badge's accessible name and its icon, a path in a 16×16 box. */
export const BADGES: Record<Badge, { label: string; path: string }> = {
  streamer: { label: "Streamer", path: "M2 4h8v8H2zM11 7l3-2v6l-3-2z" },
  moderator: { label: "Moderator", path: "M8 1l6 2v5c0 4-3 6-6 7-3-1-6-3-6-7V3z" },
  admin: {
    label: "Admin",
    path: "M8 1l2 4.6 5 .5-3.8 3.3 1.1 4.9L8 11.8l-4.3 2.5 1.1-4.9L1 6.1l5-.5z",
  },
};
