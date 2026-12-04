/**
 * Long lists. A list of 5,000 rows keeps some 30 rows in the page: each row has the same height, so
 * the rows in view follow from the scroll position alone.
 *
 * The tree holds the first rows. `live` draws the others.
 */
import { h, type VElement } from "./tree.js";

/** Rows in the tree before the first scroll: more than the tallest list shows. */
export const WINDOW_FIRST = 20;
/** Rows kept above and below what is in view. */
export const WINDOW_OVERSCAN = 8;
/** A list longer than this is windowed. */
export const WINDOW_FROM = 40;

export interface WindowRange {
  /** The first row to draw. */
  readonly start: number;
  /** The row after the last. */
  readonly end: number;
}

export function windowRange(at: {
  readonly top: number;
  readonly height: number;
  readonly rowHeight: number;
  readonly count: number;
}): WindowRange {
  const { count, rowHeight } = at;
  if (count <= 0) return { start: 0, end: 0 };
  if (!(rowHeight > 0)) return { start: 0, end: Math.min(count, WINDOW_FIRST) };
  const shown = Math.ceil(Math.max(0, at.height) / rowHeight) + 1;
  const last = Math.max(0, count - shown);
  const first = Math.min(last, Math.floor(Math.max(0, at.top) / rowHeight));
  return {
    start: Math.max(0, first - WINDOW_OVERSCAN),
    end: Math.min(count, first + shown + WINDOW_OVERSCAN),
  };
}

/** One row of a list, with its place among all of them. */
export function windowRow(index: number, count: number, row: VElement): VElement {
  return {
    ...row,
    attrs: {
      ...row.attrs,
      "data-index": index,
      "aria-setsize": count,
      "aria-posinset": index + 1,
    },
  };
}

/**
 * A list of rows that all have one height. Short lists are whole. Long ones scroll inside, and the
 * keyboard can scroll them.
 */
export function listView(
  label: string,
  count: number,
  row: (index: number) => VElement,
  className = "",
): VElement {
  const list = `itsyncs-rows ${className}`.trim();
  const rows = (n: number, at: (index: number) => VElement): VElement[] =>
    Array.from({ length: n }, (_, i) => at(i));
  if (count <= WINDOW_FROM) return h("ul", { class: list, "aria-label": label }, rows(count, row));
  const placed = (i: number): VElement => windowRow(i, count, row(i));
  return h(
    "div",
    { class: "itsyncs-window", role: "group", "aria-label": label, tabindex: 0 },
    {
      ...h("ul", { class: `${list} itsyncs-even` }, rows(WINDOW_FIRST, placed)),
      rows: { count, row: placed },
    },
  );
}
