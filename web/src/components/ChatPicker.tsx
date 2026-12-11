// The picker beside the send box: the channel's emotes, the viewer's recent picks and the emoji
// groups, with a search. A pick goes into the box at the cursor. The emoji catalogue is fetched
// when the picker is first opened. The search and ranking are in web/chat/search.ts.
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { MAX_CHARS } from "../../chat/composer.ts";
import { type Emoji, type EmojiGroup, emojiGroups, subscribeEmoji } from "../../chat/emoji.ts";
import type { Spacing } from "../../chat/insert.ts";
import { loadRecent, type Pick, rememberPick } from "../../chat/recent.ts";
import { searchEmoji, searchEmotes } from "../../chat/search.ts";
import type { Emote } from "../emotes.ts";
import { ChatEmote } from "./ChatEmote.tsx";

/** The emoji catalogue, fetched from the first time something wants it. */
export function useEmojiGroups(wanted: boolean): readonly EmojiGroup[] | undefined {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  useEffect(() => (wanted ? subscribeEmoji(redraw) : undefined), [wanted]);
  return emojiGroups();
}

type Item = { kind: "emote"; emote: Emote } | { kind: "emoji"; emoji: Emoji };
interface Section {
  name: string;
  items: Item[];
}

/** The most emoji a search lists; the best come first. */
const SEARCH_LIMIT = 150;

interface Props {
  /** Prefixed to the picker's element ids. */
  idPrefix: string;
  emotes: ReadonlyMap<string, Emote> | undefined;
  disabled: boolean;
  /** The send box, which has the focus back when the picker closes. */
  box: { current: HTMLInputElement | null };
  /** Puts `piece` in the box at the cursor; false if it would not fit. */
  insert: (piece: string, spacing: Spacing) => boolean;
}

export function ChatPicker({ idPrefix, emotes, disabled, box, insert }: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const panelId = `${idPrefix}picker`;

  function close(refocus: boolean) {
    setOpen(false);
    if (refocus) box.current?.focus();
  }

  // A press outside closes it; a tap on a button does not focus it in Safari, so focus alone
  // cannot tell.
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only hears the keys and focus of the button and dialog inside.
    <div
      ref={root}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          close(true);
        }
      }}
      onBlur={(event) => {
        // Tabbing out of the picker.
        if (open && event.relatedTarget && !root.current?.contains(event.relatedTarget as Node)) {
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className="chat-picker-toggle"
        aria-label="Emoji and emotes"
        title="Emoji and emotes"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        disabled={disabled}
        onClick={() => (open ? close(true) : setOpen(true))}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <circle cx="8" cy="8" r="6.25" />
          <path d="M5.5 9.5a3 3 0 0 0 5 0M5.8 6.2v.6M10.2 6.2v.6" />
        </svg>
      </button>
      {open && <Panel id={panelId} emotes={emotes} insert={insert} close={() => close(true)} />}
    </div>
  );
}

function Panel({
  id,
  emotes,
  insert,
  close,
}: {
  id: string;
  emotes: ReadonlyMap<string, Emote> | undefined;
  insert: Props["insert"];
  close: () => void;
}) {
  const groups = useEmojiGroups(true);
  const [query, setQuery] = useState("");
  const [recent, setRecent] = useState(() => loadRecent(storage()));
  const [full, setFull] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const search = query.trim();

  const sections = useMemo(
    () => sectionsFor(search, emotes, groups, recent),
    [search, emotes, groups, recent],
  );
  const note = full
    ? `No room: a message holds up to ${MAX_CHARS} characters.`
    : !groups
      ? "Loading emoji…"
      : sections.length === 0
        ? `Nothing matches "${search}".`
        : "";

  function pick(item: Item, keepOpen: boolean) {
    const emote = item.kind === "emote";
    const piece = emote ? item.emote.code : item.emoji[0];
    if (!insert(piece, emote ? { lead: true, trail: true } : {})) {
      setFull(true);
      return;
    }
    setFull(false);
    setRecent(rememberPick(storage(), { kind: item.kind, value: piece }));
    if (!keepOpen) close();
  }

  function items(): HTMLElement[] {
    return [...(list.current?.querySelectorAll<HTMLElement>(".chat-pick") ?? [])];
  }

  const onArrow = (event: KeyboardEvent) => arrow(event, items(), () => searchBox.current?.focus());
  const first = sections[0]?.items[0];
  return (
    <div id={id} className="chat-picker-panel" role="dialog" aria-label="Emoji and emotes">
      <input
        ref={searchBox}
        type="search"
        className="chat-picker-search"
        aria-label="Search emoji and emotes"
        placeholder="Search"
        autoComplete="off"
        // biome-ignore lint/a11y/noAutofocus: the viewer just opened the dialog to search it.
        autoFocus
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setFull(false);
        }}
        onKeyDown={(event) => {
          // It sits in the send form; Enter must not send.
          if (event.key === "Enter") {
            event.preventDefault();
            if (search && first) pick(first, event.shiftKey);
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            items()[0]?.focus();
          }
        }}
      />
      <div ref={list} className="chat-picker-list">
        {sections.map((section, index) => (
          <div key={section.name}>
            <h3 className="chat-picker-heading">{section.name}</h3>
            <div className="chat-picker-grid">
              {section.items.map((item, at) => (
                <PickButton
                  key={item.kind === "emote" ? `e:${item.emote.code}` : item.emoji[0]}
                  item={item}
                  // Tab reaches the first one; the arrow keys go on from there.
                  tabIndex={index === 0 && at === 0 ? 0 : -1}
                  onPick={pick}
                  onKeyDown={onArrow}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
      <p className="chat-picker-note" aria-live="polite">
        {note}
      </p>
    </div>
  );
}

function PickButton({
  item,
  tabIndex,
  onPick,
  onKeyDown,
}: {
  item: Item;
  tabIndex: number;
  onPick: (item: Item, keepOpen: boolean) => void;
  onKeyDown: (event: KeyboardEvent) => void;
}): ReactNode {
  const emote = item.kind === "emote";
  return (
    <button
      type="button"
      className="chat-pick"
      tabIndex={tabIndex}
      aria-label={emote ? item.emote.code : item.emoji[1]}
      title={emote ? item.emote.code : `${item.emoji[1]} (:${item.emoji[2][0]}:)`}
      onClick={(event) => onPick(item, event.shiftKey)}
      onKeyDown={onKeyDown}
    >
      {emote ? <ChatEmote emote={item.emote} /> : item.emoji[0]}
    </button>
  );
}

/** What the list shows: the search's matches, or the emotes, recent picks and every group. */
function sectionsFor(
  search: string,
  emotes: ReadonlyMap<string, Emote> | undefined,
  groups: readonly EmojiGroup[] | undefined,
  recent: readonly Pick[],
): Section[] {
  const emoteItems = (found: Iterable<Emote>): Item[] =>
    [...found].map((emote) => ({ kind: "emote", emote }));
  const emojiItems = (found: Iterable<Emoji>): Item[] =>
    [...found].map((emoji) => ({ kind: "emoji", emoji }));
  const all = groups?.flatMap((group) => group.emoji) ?? [];
  const sections: Section[] = [];
  if (search) {
    sections.push(
      { name: "Channel emotes", items: emoteItems(searchEmotes(search, emotes?.values() ?? [])) },
      { name: "Emoji", items: emojiItems(searchEmoji(search, all, SEARCH_LIMIT)) },
    );
  } else {
    const byChar = new Map(all.map((emoji) => [emoji[0], emoji]));
    const recents = recent.flatMap((pick): Item[] => {
      const emote = pick.kind === "emote" ? emotes?.get(pick.value) : undefined;
      const emoji = pick.kind === "emoji" ? byChar.get(pick.value) : undefined;
      if (emote) return [{ kind: "emote", emote }];
      return emoji ? [{ kind: "emoji", emoji }] : [];
    });
    sections.push(
      { name: "Channel emotes", items: emoteItems(emotes?.values() ?? []) },
      { name: "Recent", items: recents },
      ...(groups ?? []).map((group) => ({ name: group.name, items: emojiItems(group.emoji) })),
    );
  }
  return sections.filter((section) => section.items.length > 0);
}

/** The arrow keys move between the picks, by what is on screen: up and down keep the column. */
function arrow(event: KeyboardEvent, items: HTMLElement[], toSearch: () => void) {
  const from = items.indexOf(event.target as HTMLElement);
  if (from < 0) return;
  const down = event.key === "ArrowDown";
  let next: HTMLElement | undefined;
  if (event.key === "ArrowRight") next = items[from + 1];
  else if (event.key === "ArrowLeft") next = items[from - 1];
  else if (down || event.key === "ArrowUp") next = neighbour(items, items[from], down);
  else return;
  event.preventDefault();
  if (next) next.focus();
  // Up from the first row: back to the search.
  else if (event.key === "ArrowUp") toSearch();
}

/** The pick in the row below (or above) `from` that is closest to its column. */
function neighbour(
  items: HTMLElement[],
  from: HTMLElement,
  down: boolean,
): HTMLElement | undefined {
  const at = from.getBoundingClientRect();
  let best: { item: HTMLElement; row: number; gap: number } | undefined;
  for (const item of items) {
    const box = item.getBoundingClientRect();
    const row = down ? box.top - at.top : at.top - box.top;
    if (row < 2) continue;
    const gap = Math.abs(box.left - at.left);
    if (!best || row < best.row - 2 || (Math.abs(row - best.row) <= 2 && gap < best.gap)) {
      best = { item, row, gap };
    }
  }
  return best?.item;
}

/** localStorage, or nothing where the browser refuses it. */
function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}
