// The top bar's search field with suggestions (#250): channels and categories from GET /api/search
// as the viewer types (debounced, a stale request cancelled), and recent searches while the field
// is empty. A combobox: arrows move through the list, Enter opens the highlighted option, Escape
// closes it. With nothing highlighted, Enter submits the form to the search page as before.

import { useEffect, useId, useRef, useState } from "react";
import type { SearchResults } from "../search.ts";
import {
  addRecent,
  clearRecent,
  loadRecent,
  maxSuggestions,
  minTerm,
  moveActive,
  recentSuggestions,
  type Suggestion,
  suggestions,
  viewerNote,
} from "../suggest.ts";

const debounceMs = 200;

type Fetched =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; items: Suggestion[] };

export function SearchBox() {
  const id = useId();
  const listId = `${id}-list`;
  const root = useRef<HTMLElement>(null);
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [recent, setRecent] = useState<string[]>([]);
  const [fetched, setFetched] = useState<Fetched>({ status: "idle" });
  const [attempt, setAttempt] = useState(0);
  const term = text.trim();
  const searching = term.length >= minTerm;

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry changes `attempt` to ask again.
  useEffect(() => {
    if (!searching) {
      setFetched({ status: "idle" });
      return;
    }
    const controller = new AbortController();
    setFetched({ status: "loading" });
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(
          `/api/search?${new URLSearchParams({ q: term, limit: String(maxSuggestions) })}`,
          { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) },
        );
        if (!response.ok) throw new Error(String(response.status));
        const results = (await response.json()) as SearchResults;
        setFetched({ status: "ready", items: suggestions(results) });
      } catch {
        if (!controller.signal.aborted) setFetched({ status: "error" });
      }
    }, debounceMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [term, searching, attempt]);

  const items: Suggestion[] = searching
    ? fetched.status === "ready"
      ? fetched.items
      : []
    : recentSuggestions(recent);
  const showList = open && items.length > 0;
  const showError = open && searching && fetched.status === "error";
  const showEmpty = open && searching && fetched.status === "ready" && items.length === 0;
  const expanded = showList;
  const activeId = showList && active >= 0 ? `${id}-opt-${active}` : undefined;

  const show = () => {
    setRecent(loadRecent(localStorage));
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    setActive(-1);
  };
  const remember = (value: string) => setRecent(addRecent(localStorage, value));
  const choose = (item: Suggestion) => {
    remember(item.recent ? item.label : term || item.label);
    window.location.assign(item.href);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        close();
      }
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) show();
      setActive(moveActive(active, items.length, event.key));
    } else if (event.key === "Enter" && showList && active >= 0 && items[active]) {
      event.preventDefault();
      choose(items[active]);
    }
  };

  return (
    <search
      className="shell-search"
      ref={root}
      onBlur={(event) => {
        if (!root.current?.contains(event.relatedTarget)) close();
      }}
    >
      <form
        action="/search.html"
        method="get"
        onSubmit={() => {
          if (term) remember(term);
        }}
      >
        <label className="sr" htmlFor={`${id}-input`}>
          Search Zaal
        </label>
        <input
          id={`${id}-input`}
          role="combobox"
          aria-expanded={expanded}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          type="search"
          name="q"
          placeholder="Search"
          autoComplete="off"
          enterKeyHint="search"
          value={text}
          onChange={(event) => {
            setText(event.currentTarget.value);
            setActive(-1);
            show();
          }}
          onFocus={show}
          onClick={show}
          onKeyDown={onKeyDown}
        />
      </form>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Keeps the field focused when the list is clicked. */}
      <div
        role="presentation"
        className="search-suggest"
        hidden={!(showList || showError || showEmpty)}
        onMouseDown={(event) => event.preventDefault()}
      >
        {showList && (
          <>
            {!searching && (
              <div className="search-suggest-head">
                <span>Recent searches</span>
                <button
                  type="button"
                  onClick={() => {
                    clearRecent(localStorage);
                    setRecent([]);
                    close();
                  }}
                >
                  Clear
                </button>
              </div>
            )}
            <div
              id={listId}
              role="listbox"
              className="search-suggest-list"
              aria-label={searching ? "Suggestions" : "Recent searches"}
            >
              {items.map((item, i) => (
                // biome-ignore lint/a11y/useFocusableInteractive lint/a11y/useKeyWithClickEvents: The field keeps focus and drives the options by keyboard.
                <div
                  className="search-suggest-option"
                  key={item.key}
                  id={`${id}-opt-${i}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(item)}
                >
                  <span className="search-suggest-label">{item.label}</span>
                  {item.live && (
                    <span className="search-suggest-live">
                      <span aria-hidden="true" className="search-suggest-dot" />
                      Live, {viewerNote(item.live.viewers)}
                    </span>
                  )}
                  {item.recent && <span className="search-suggest-note">Recent</span>}
                </div>
              ))}
            </div>
          </>
        )}
        {!showList && <div id={listId} role="listbox" aria-label="Suggestions" hidden />}
        {showError && (
          <div className="search-suggest-status" role="alert">
            <span>Cannot load suggestions.</span>
            <button type="button" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </button>
          </div>
        )}
        {showEmpty && (
          <div className="search-suggest-status">No suggestions. Press Enter to search.</div>
        )}
      </div>
    </search>
  );
}
