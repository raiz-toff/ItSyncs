/**
 * Values the kernel remembers from one checkpoint to the next, so a table or a check whose inputs
 * did not change is not read or run again.
 *
 * Every remembered value is keyed by the inputs it was computed from, compared by identity. That is
 * sound only for inputs that are never changed in place: the store doubles' tables, which a write
 * replaces and never edits (copy on write), the frozen records they hold, and the ledger's
 * append-only logs, named by their length. Only the kernel holds one: it reads true state with it,
 * and only its checkpoint, which keeps each finding once, runs the checks with it. Anything else,
 * such as a test that edits a snapshot and checks it again, uses `NO_MEMO`, which always computes.
 */

export interface Memo {
  /** The value computed for these inputs last time, or a fresh one when any input differs. */
  part<T>(name: string, inputs: readonly unknown[], compute: () => T): T;
  /** The same for one record, remembered for as long as the record itself is. */
  row<T>(name: string, record: object, inputs: readonly unknown[], compute: () => T): T;
  /** A state kept under this name from one call to the next. Always a fresh one without a memo. */
  state<S extends object>(name: string, start: () => S): S;
  /**
   * Whether these inputs differ from the last ones given under this name. A check whose inputs are
   * unchanged finds exactly what it found last time, which the checkpoint has already recorded, so
   * it need not run. Always true without a memo.
   */
  changed(name: string, inputs: readonly unknown[]): boolean;
  /**
   * Visits the items of a list in order, carrying a state from item to item. With a memo, an item
   * already visited under the same context is not visited again: the state it left is kept, and only
   * the items added at the end since are visited. A changed context, or a list whose visited items
   * are not all still in place, starts over from `start`. So `visit` must depend only on the items
   * before it and on the context.
   */
  fold<T, S>(
    name: string,
    list: readonly T[],
    context: readonly unknown[],
    start: () => S,
    visit: (state: S, item: T) => void,
  ): S;
}

/** Computes everything, every time. */
export const NO_MEMO: Memo = {
  part: (_name, _inputs, compute) => compute(),
  row: (_name, _record, _inputs, compute) => compute(),
  state: (_name, start) => start(),
  changed: () => true,
  fold: (_name, list, _context, start, visit) => {
    const state = start();
    for (const item of list) visit(state, item);
    return state;
  },
};

interface Remembered {
  readonly inputs: readonly unknown[];
  readonly value: unknown;
}

interface Folded {
  list: readonly unknown[];
  readonly context: readonly unknown[];
  readonly state: unknown;
  visited: number;
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** Whether `list` holds the first `count` items of `before`, the same ones in the same places. */
function startsWith(list: readonly unknown[], before: readonly unknown[], count: number): boolean {
  if (list === before) return true;
  for (let i = 0; i < count; i += 1) if (list[i] !== before[i]) return false;
  return true;
}

export class CheckpointMemo implements Memo {
  readonly #parts = new Map<string, Remembered>();
  readonly #rows = new Map<string, WeakMap<object, Remembered>>();
  readonly #inputs = new Map<string, readonly unknown[]>();
  readonly #folds = new Map<string, Folded>();
  readonly #states = new Map<string, object>();

  state<S extends object>(name: string, start: () => S): S {
    let known = this.#states.get(name);
    if (known === undefined) {
      known = start();
      this.#states.set(name, known);
    }
    return known as S;
  }

  changed(name: string, inputs: readonly unknown[]): boolean {
    const known = this.#inputs.get(name);
    this.#inputs.set(name, inputs);
    return known === undefined || !sameInputs(known, inputs);
  }

  fold<T, S>(
    name: string,
    list: readonly T[],
    context: readonly unknown[],
    start: () => S,
    visit: (state: S, item: T) => void,
  ): S {
    let known = this.#folds.get(name);
    const resumable =
      known !== undefined &&
      known.visited <= list.length &&
      sameInputs(known.context, context) &&
      startsWith(list, known.list, known.visited);
    if (!resumable || known === undefined) {
      known = { list, context, state: start(), visited: 0 };
      this.#folds.set(name, known);
    }
    known.list = list;
    const state = known.state as S;
    for (let i = known.visited; i < list.length; i += 1) visit(state, list[i] as T);
    known.visited = list.length;
    return state;
  }

  part<T>(name: string, inputs: readonly unknown[], compute: () => T): T {
    const known = this.#parts.get(name);
    if (known !== undefined && sameInputs(known.inputs, inputs)) return known.value as T;
    const value = compute();
    this.#parts.set(name, { inputs, value });
    return value;
  }

  row<T>(name: string, record: object, inputs: readonly unknown[], compute: () => T): T {
    let rows = this.#rows.get(name);
    if (rows === undefined) {
      rows = new WeakMap();
      this.#rows.set(name, rows);
    }
    const known = rows.get(record);
    if (known !== undefined && sameInputs(known.inputs, inputs)) return known.value as T;
    const value = compute();
    rows.set(record, { inputs, value });
    return value;
  }
}
