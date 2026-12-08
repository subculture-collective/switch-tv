// The search page, for now only the term and a note that results are coming (#241).

import { Shell } from "./Shell.tsx";

export function Search() {
  const term = new URLSearchParams(window.location.search).get("q")?.trim() ?? "";
  return (
    <Shell>
      <h1>Search</h1>
      {term ? (
        <p>
          You searched for <strong data-testid="search-term">{term}</strong>.
        </p>
      ) : (
        <p>Type a term in the search field above.</p>
      )}
      <p>Search results are coming.</p>
    </Shell>
  );
}
