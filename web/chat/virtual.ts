// Which rows of a long chat log to mount, and where the log is scrolled to. A row counts as
// ESTIMATE high until it has been mounted and measured. The log either follows the newest line
// or is paused, holding one row in place on screen, so lines that come, go or change height
// elsewhere do not move what the viewer is reading. See README.md. No DOM, so it runs under
// `node --test`.

/** The height of a one-line row, in pixels. */
export const ESTIMATE = 29;
/** How far beyond the viewport rows stay mounted, in pixels. */
export const OVERSCAN = 300;

interface Row {
  id: string;
}

export interface Slice {
  /** The rows to mount: from `start` up to, not including, `end`. */
  start: number;
  end: number;
  /** The height of the rows before and after them. */
  above: number;
  below: number;
}

export class LogView {
  #rows: readonly Row[] = [];
  readonly #heights = new Map<string, number>();
  #viewport = 600;
  // The row held in place and how far below its top the log's top edge is; null follows.
  #anchor: { id: string; offset: number } | null = null;
  // The lines there when the viewer paused; any other is new.
  #old = new Set<string>();

  get paused(): boolean {
    return this.#anchor !== null;
  }

  /** How many lines have come since the viewer paused. */
  get unseen(): number {
    if (!this.paused) return 0;
    return this.#rows.reduce((count, row) => (this.#old.has(row.id) ? count : count + 1), 0);
  }

  /** Takes the log's lines, oldest first. */
  update(rows: readonly Row[]): void {
    if (rows === this.#rows) return;
    const before = this.#rows;
    this.#rows = rows;
    const ids = new Set(rows.map((row) => row.id));
    if (this.#anchor && !ids.has(this.#anchor.id)) {
      this.#anchor = this.#moveAnchor(before, ids, this.#anchor);
    }
    for (const id of this.#heights.keys()) if (!ids.has(id)) this.#heights.delete(id);
  }

  /** Takes a mounted row's height; true when it differs from what was counted. */
  measure(id: string, height: number): boolean {
    if (Math.abs(this.#height(id) - height) < 0.5) return false;
    this.#heights.set(id, height);
    return true;
  }

  /** Takes the height of the log on screen; true when it changed. */
  resize(viewport: number): boolean {
    if (viewport === this.#viewport) return false;
    this.#viewport = viewport;
    return true;
  }

  slice(): Slice {
    const rows = this.#rows;
    let end = rows.length;
    let start = end;
    // How much must be mounted before `start`.
    let before = this.#viewport + OVERSCAN;
    if (this.#anchor) {
      const { id, offset } = this.#anchor;
      start = this.#index(id);
      end = start;
      let after = Math.max(0, offset) + this.#viewport + OVERSCAN;
      while (end < rows.length && after > 0) after -= this.#height(rows[end++].id);
      // Near the end the log cannot scroll that far down, so more rows above are in view.
      before = OVERSCAN - Math.min(0, offset) + Math.max(0, after);
    }
    while (start > 0 && before > 0) before -= this.#height(rows[--start].id);
    return { start, end, above: this.#sum(0, start), below: this.#sum(end, rows.length) };
  }

  /** Where the log's scroll position belongs while paused; null while following. */
  top(): number | null {
    if (!this.#anchor) return null;
    return this.#sum(0, this.#index(this.#anchor.id)) + this.#anchor.offset;
  }

  /** The viewer scrolled: at the end the log follows, anywhere else it pauses there. */
  scrolled(scrollTop: number, atEnd: boolean): void {
    if (atEnd) {
      this.follow();
      return;
    }
    // Holds the first row that starts in view, so that one cut off by the top edge grows out of
    // view; or the one cut off, when it fills the log.
    let top = 0;
    let cut: { id: string; offset: number } | undefined;
    for (const { id } of this.#rows) {
      if (top >= scrollTop) {
        if (cut && top >= scrollTop + this.#viewport) break;
        this.#hold(id, scrollTop - top);
        return;
      }
      cut = { id, offset: scrollTop - top };
      top += this.#height(id);
    }
    if (cut) this.#hold(cut.id, cut.offset);
  }

  follow(): void {
    this.#anchor = null;
    this.#old.clear();
  }

  /** Pauses with a line a third of the way down the log; false when it is not loaded. */
  jumpTo(id: string): boolean {
    if (this.#index(id) < 0) return false;
    this.#hold(id, -this.#viewport / 3);
    return true;
  }

  #hold(id: string, offset: number): void {
    if (!this.#anchor) this.#old = new Set(this.#rows.map((row) => row.id));
    this.#anchor = { id, offset };
  }

  /**
   * Another row to hold when the held one has gone: the next one left, so that it stays where
   * it was on screen, or the one before when none follows.
   */
  #moveAnchor(
    before: readonly Row[],
    ids: ReadonlySet<string>,
    anchor: { id: string; offset: number },
  ): { id: string; offset: number } | null {
    const gone = before.findIndex((row) => row.id === anchor.id);
    let offset = anchor.offset;
    for (let i = gone; i < before.length; i++) {
      if (ids.has(before[i].id)) return { id: before[i].id, offset };
      offset -= this.#height(before[i].id);
    }
    for (let i = gone - 1; i >= 0; i--) {
      const { id } = before[i];
      if (ids.has(id)) return { id, offset: this.#height(id) + anchor.offset };
    }
    return null;
  }

  #index(id: string): number {
    return this.#rows.findIndex((row) => row.id === id);
  }

  #height(id: string): number {
    return this.#heights.get(id) ?? ESTIMATE;
  }

  #sum(start: number, end: number): number {
    let total = 0;
    for (let i = start; i < end; i++) total += this.#height(this.#rows[i].id);
    return total;
  }
}
