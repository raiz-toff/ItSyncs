/**
 * Leftover local files (data-model 3.2 `leftover`; FR-030, INV-3; option A2 of 2026-11-22).
 *
 * A conflict copy the device pulled before its own conflict copy was acknowledged as that file
 * leaves a local file at the copy's path that does not stand for the copy: the user's bytes were
 * adopted at the user's path, or the user's delete is queued for the copy. That file is changed only
 * once the journal backs the change on this device: the acknowledged delete or move of the copy
 * records the sequence of its entry (`after`), and once the cursor has passed that entry, so that it
 * was delivered here, the file is removed (a delete) or moved onto the user's file, which holds the
 * same bytes (a move). The change is an intent committed with the record's end, so a crash resumes
 * it. Bytes that differ by then are left where they are, and the next scan records them as new.
 */
import type { Binding, FileId, JournalPosition, Seq, VaultIntent } from "@obsidockd/protocol";
import { toSafeCount } from "@obsidockd/protocol";
import { isLive, nextIntentId } from "../core.js";
import type { Draft } from "../mirror.js";
import { rowsThat } from "../row-index.js";
import { BINDINGS } from "../tables.js";

/** The binding with no leftover recorded. */
export function withoutLeftover(binding: Binding): Binding {
  const { leftover, ...rest } = binding;
  void leftover;
  return rest;
}

/** The intent that ends the leftover of `binding`, or null when nothing is to change. */
function intentFor(draft: Draft, binding: Binding): VaultIntent | null {
  const leftover = binding.leftover;
  if (leftover === undefined) return null;
  const base = {
    intentId: nextIntentId({ ...draft.base, intents: draft.intents() }),
    started: false,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    fileId: binding.fileId,
    path: leftover.path,
    contentHash: null,
    expectedSource: leftover.contentHash,
  } as const;
  if (!isLive(binding))
    return { ...base, action: "remove", toPath: null, expectedTarget: "absent" };
  if (binding.path === leftover.path) return null;
  // The user's file at the binding's path holds the same bytes, so the move only removes the
  // source, which the delivered move of this file backs.
  return { ...base, action: "move", toPath: binding.path, expectedTarget: leftover.contentHash };
}

/** Ends the leftover of `binding` now: its intent and the record's end, in one commit. */
function endLeftover(draft: Draft, binding: Binding): void {
  const intent = intentFor(draft, binding);
  draft.putBinding(withoutLeftover(binding));
  if (intent !== null) draft.putIntent(intent);
}

/**
 * The acknowledged delete or move of each of `files`, whose entry is at `seq`, backs the end of its
 * leftover once that entry has reached this device. With the cursor already past it, it ends now.
 */
export function leftoversBackedAt(
  draft: Draft,
  files: readonly FileId[],
  seq: Seq | null,
  cursor: JournalPosition | null,
): void {
  if (seq === null) return;
  for (const file of files) {
    const binding = draft.binding(file);
    const leftover = binding?.leftover;
    if (binding === null || leftover === undefined) continue;
    const backed: Binding = { ...binding, leftover: { ...leftover, after: seq } };
    if (cursor !== null && cursor.seq >= seq) endLeftover(draft, backed);
    else draft.putBinding(backed);
  }
}

/** The cursor moved to `end`: every leftover whose backing entry it passed ends now. */
export function leftoversPassed(draft: Draft, end: Seq): void {
  for (const binding of rowsThat(draft.bindings(), BINDINGS, "leftover")) {
    const after = binding.leftover?.after ?? null;
    if (after !== null && after <= end) endLeftover(draft, binding);
  }
}
