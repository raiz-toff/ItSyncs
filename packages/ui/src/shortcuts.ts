/**
 * Keyboard shortcuts. Each surface lists its own. A single key works only while the focus is outside
 * a field, and the person can turn single keys off (WCAG 2.1.4). No shortcut removes anything.
 */
import { button, buttonView } from "./parts.js";
import { type Action, h, type VElement, withAction } from "./tree.js";

export interface Shortcut {
  /** One key, or two pressed one after the other, such as "g d". Names of `KeyboardEvent.key`. */
  readonly keys: string;
  readonly label: string;
  readonly action: Action;
}

export interface KeyPress {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly timeStamp: number;
  readonly target?: unknown;
}

/** The longest time between the two keys of one shortcut. */
export const SEQUENCE_MS = 1000;

const TYPED = new Set(["INPUT", "TEXTAREA", "SELECT"]);

function inField(target: unknown): boolean {
  const t = target as { tagName?: string; type?: string; isContentEditable?: boolean } | null;
  if (t === null || t === undefined) return false;
  if (t.isContentEditable === true) return true;
  if (t.type === "checkbox" || t.type === "radio") return false;
  return TYPED.has(t.tagName ?? "");
}

/** Reads key presses, and says which action one of them ends. */
export class ShortcutReader {
  readonly #shortcuts: readonly Shortcut[];
  #first: { readonly key: string; readonly at: number } | null = null;

  constructor(shortcuts: readonly Shortcut[]) {
    this.#shortcuts = shortcuts;
  }

  read(press: KeyPress): Action | null {
    const first = this.#first;
    this.#first = null;
    if (press.ctrlKey === true || press.metaKey === true || press.altKey === true) return null;
    if (inField(press.target)) return null;
    const of = (keys: string): Action | undefined =>
      this.#shortcuts.find((s) => s.keys === keys)?.action;
    const pair =
      first !== null && press.timeStamp - first.at <= SEQUENCE_MS
        ? of(`${first.key} ${press.key}`)
        : undefined;
    const action = pair ?? of(press.key);
    if (action !== undefined) return action;
    if (this.#shortcuts.some((s) => s.keys.startsWith(`${press.key} `))) {
      this.#first = { key: press.key, at: press.timeStamp };
    }
    return null;
  }
}

/** The row to go to, with the ends of the list as its ends. Null when there is none. */
export function nextRow(current: number, by: 1 | -1, count: number): number | null {
  if (count === 0) return null;
  if (current < 0) return by === 1 ? 0 : count - 1;
  return Math.max(0, Math.min(count - 1, current + by));
}

/** How a key is written on it. */
export const KEY_NAMES: Readonly<Record<string, string>> = {
  ArrowDown: "Down",
  ArrowUp: "Up",
  Escape: "Esc",
};

/** The list of shortcuts, with the switch that turns them off. */
export function shortcutsView(shortcuts: readonly Shortcut[], on: boolean): VElement {
  const rows = new Map<string, string[]>();
  for (const s of shortcuts) rows.set(s.label, [...(rows.get(s.label) ?? []), s.keys]);
  return h(
    "dialog",
    { class: "itsyncs-dialog", "aria-labelledby": "shortcuts-title" },
    h("h2", { id: "shortcuts-title", class: "itsyncs-dialog-title" }, "Keyboard shortcuts"),
    h(
      "dl",
      { class: "itsyncs-shortcuts" },
      [...rows].map(([label, keys]) => [
        h("dt", {}, label),
        h(
          "dd",
          {},
          keys.map((k, i) => [
            i === 0 ? null : h("span", { class: "itsyncs-help" }, " or "),
            k.split(" ").map((part) => h("kbd", { class: "itsyncs-key" }, KEY_NAMES[part] ?? part)),
          ]),
        ),
      ]),
    ),
    h(
      "div",
      { class: "itsyncs-check-row" },
      withAction(
        h("input", {
          id: "shortcuts-on",
          type: "checkbox",
          class: "itsyncs-check",
          checked: on,
        }),
        { kind: "toggle-shortcuts" },
      ),
      h("label", { for: "shortcuts-on" }, "Use single keys"),
    ),
    h(
      "div",
      { class: "itsyncs-actions itsyncs-actions-end" },
      buttonView(button("Close", { kind: "close" }, "main"), { autofocus: true }),
    ),
  );
}
