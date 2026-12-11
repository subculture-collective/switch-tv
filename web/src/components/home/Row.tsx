// A row of cards on the home page, with its own heading and its own loading, empty and failed
// messages, so that one row failing does not hide the others.

import type { ReactNode } from "react";

export type RowState<T> = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; items: T[] };

export function Row<T>({
  id,
  title,
  state,
  empty,
  failed,
  more,
  children,
}: {
  id: string;
  title: string;
  state: RowState<T>;
  /** One line for a row with nothing in it, and one for a row that did not load. */
  empty?: string;
  failed?: string;
  /** A link at the end of the heading, such as "Browse all". */
  more?: ReactNode;
  children: (items: T[]) => ReactNode;
}) {
  return (
    <section className="home-row" aria-labelledby={id}>
      <div className="home-row-head">
        <h2 id={id}>{title}</h2>
        {more}
      </div>
      {state.kind === "loading" ? (
        <p className="quiet">Loading…</p>
      ) : state.kind === "failed" ? (
        <p className="quiet" role="status">
          {failed}
        </p>
      ) : state.items.length === 0 ? (
        <p className="quiet">{empty}</p>
      ) : (
        <ul className="cards" aria-label={title}>
          {children(state.items)}
        </ul>
      )}
    </section>
  );
}
