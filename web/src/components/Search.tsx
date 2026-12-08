// The search page: what GET /api/search finds for ?q=, in groups with a tab for each type and a
// "Show more" per group. A term with no results lists related searches. Videos (past broadcasts)
// have no search API yet, so that tab says so; Categories stays empty until streams have them.

import { useEffect, useState } from "react";
import { getMature } from "../preferences.ts";
import {
  firstHit,
  type Group,
  type Hit,
  hits,
  isEmpty,
  parseSearchQuery,
  previewSize,
  relatedSearches,
  type SearchResults,
  searchPage,
  type Tab,
  tabs,
  withoutMature,
} from "../search.ts";
import "../styles/search.css";
import { Shell } from "./Shell.tsx";

const tabLabels: Record<Tab, string> = {
  all: "All",
  channels: "Channels",
  live: "Live",
  videos: "Videos",
  clips: "Clips",
  categories: "Categories",
};
const groupTitles: Record<Group, string> = {
  channels: "Channels",
  live: "Live now",
  clips: "Clips",
  categories: "Categories",
};
const groupOrder: Group[] = ["channels", "live", "clips", "categories"];

type Loaded =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; results: SearchResults; liveNames: string[] };

async function getJSON<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (response.status === 429) throw new Error("Too many searches; wait a little and try again.");
  if (!response.ok) throw new Error("Cannot search now; try again.");
  return (await response.json()) as T;
}

export function Search() {
  const { term, tab: initialTab } = parseSearchQuery(window.location.search);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [expanded, setExpanded] = useState<Set<Group>>(new Set());
  const [loaded, setLoaded] = useState<Loaded>({ status: term ? "loading" : "ready" } as Loaded);

  useEffect(() => {
    if (!term) return;
    const controller = new AbortController();
    (async () => {
      try {
        const results = withoutMature(
          await getJSON<SearchResults>(
            `/api/search?${new URLSearchParams({ q: term, limit: "25" })}`,
            controller.signal,
          ),
          getMature() === "hide",
        );
        // Only an empty search needs the live channels, for its related searches.
        let liveNames: string[] = [];
        if (isEmpty(results)) {
          try {
            const { channels } = await getJSON<{ channels: { name: string }[] }>(
              "/api/directory",
              controller.signal,
            );
            liveNames = channels.map((c) => c.name);
          } catch {
            // Related searches are only a help.
          }
        }
        setLoaded({ status: "ready", results, liveNames });
      } catch (error) {
        if (controller.signal.aborted) return;
        setLoaded({ status: "error", message: (error as Error).message });
      }
    })();
    return () => controller.abort();
  }, [term]);

  const results = loaded.status === "ready" && term ? loaded.results : undefined;

  // Enter on the page itself, not on a control, opens the first result.
  useEffect(() => {
    if (!results) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Enter" || event.defaultPrevented) return;
      if ((event.target as Element | null)?.closest("a, button, input, select, textarea")) return;
      const first = results && firstHit(results);
      if (first) window.location.assign(first.href);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [results]);

  function choose(next: Tab) {
    setTab(next);
    history.replaceState(null, "", searchPage(term, next));
  }

  const groups = results ? hits(results) : undefined;
  const shown = tab === "all" ? groupOrder : groupOrder.filter((g) => g === tab);

  return (
    <Shell>
      <h1>Search</h1>
      {term ? (
        <p>
          Results for <strong data-testid="search-term">{term}</strong>
        </p>
      ) : (
        <p>Type a term in the search field above.</p>
      )}
      {term && (
        <div role="tablist" aria-label="Result types" className="search-tabs">
          {tabs.map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => choose(t)}
            >
              {tabLabels[t]}
              {groups && t !== "all" && t !== "videos" ? ` ${groups[t].length}` : ""}
            </button>
          ))}
        </div>
      )}
      <div role="tabpanel" aria-label={tabLabels[tab]} className="search-panel">
        {term && loaded.status === "loading" && <p className="quiet">Searching</p>}
        {loaded.status === "error" && <p role="alert">{loaded.message}</p>}
        {results && groups && tab === "videos" && (
          <p className="quiet">Searching past broadcasts is not available yet.</p>
        )}
        {results && groups && tab !== "videos" && isEmpty(results) && (
          <NoResults
            term={term}
            results={results}
            liveNames={loaded.status === "ready" ? loaded.liveNames : []}
          />
        )}
        {results &&
          groups &&
          tab !== "videos" &&
          !isEmpty(results) &&
          shown.map((group) => {
            const all = groups[group];
            if (!all.length) {
              return tab === "all" ? null : (
                <p key={group} className="quiet">
                  No {groupTitles[group].toLowerCase()} match.
                </p>
              );
            }
            const open = tab !== "all" || expanded.has(group);
            const list = open ? all : all.slice(0, previewSize);
            return (
              <section key={group} aria-label={groupTitles[group]}>
                <h2>{groupTitles[group]}</h2>
                <HitList hits={list} label={groupTitles[group]} />
                {!open && all.length > previewSize && (
                  <button
                    type="button"
                    className="search-more"
                    onClick={() => setExpanded(new Set(expanded).add(group))}
                  >
                    Show more {groupTitles[group].toLowerCase()} ({all.length - previewSize})
                  </button>
                )}
              </section>
            );
          })}
      </div>
    </Shell>
  );
}

function HitList({ hits, label }: { hits: Hit[]; label: string }) {
  return (
    <ul className="search-hits" aria-label={`${label} results`}>
      {hits.map((hit) => (
        <li key={hit.key}>
          <a href={hit.href}>{hit.label}</a>
          {hit.note && <span className="quiet"> {hit.note}</span>}
        </li>
      ))}
    </ul>
  );
}

function NoResults({
  term,
  results,
  liveNames,
}: {
  term: string;
  results: SearchResults;
  liveNames: string[];
}) {
  const related = relatedSearches(term, results.suggestions, liveNames);
  return (
    <div data-testid="search-empty">
      <p>
        Nothing matches <strong>{term}</strong>.
      </p>
      {related.length > 0 && (
        <>
          <h2>Related searches</h2>
          <ul className="search-hits" aria-label="Related searches">
            {related.map((r) => (
              <li key={r}>
                <a href={searchPage(r)}>{r}</a>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
