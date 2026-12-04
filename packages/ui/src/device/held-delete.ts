/**
 * The prompt on the device whose delete the server paused. It offers nothing that decides: only the
 * owner does, on the server's page. It says what the server answered, not what it did since.
 *
 * Answers (constitution X): Is my data safe? What do I do?
 */
import type { MissingItem } from "@obsidockd/protocol";
import { plural } from "../format.js";
import { type ButtonVm, button, type StateText } from "../parts.js";
import { BUTTON } from "./text.js";

export interface HeldDeletePromptVm extends StateText {
  readonly title: string;
  readonly line: string;
  readonly paths: readonly string[];
  readonly more: string | null;
  readonly buttons: readonly ButtonVm[];
}

const SHOWN = 5;

/** Null when no delete waits. */
export function heldDeletePromptModel(missing: readonly MissingItem[]): HeldDeletePromptVm | null {
  const waiting = missing.filter((m) => m.holdId !== null);
  const n = waiting.length;
  if (n === 0) return null;
  const rest = n - SHOWN;
  return {
    title: plural(n, "Delete waiting for approval", "{n} deletes waiting for approval"),
    line: "Nothing was deleted when the server answered. Its owner decides.",
    what: plural(
      n,
      "The server paused the delete of {n} file from this device and asks its owner first.",
      "The server paused the deletes of {n} files from this device and asks its owner first.",
    ),
    safe: "When the server answered, nothing had been deleted there.",
    todo: "Nothing to do here. There is no time limit. If you are the owner, open the admin page and decide there.",
    paths: waiting.slice(0, SHOWN).map((m) => m.path),
    more: rest > 0 ? plural(rest, "and {n} more file", "and {n} more files") : null,
    buttons: [
      button("Close", { kind: "close" }, "main"),
      button(BUTTON.serverPage, { kind: "open-server-page" }),
    ],
  };
}
