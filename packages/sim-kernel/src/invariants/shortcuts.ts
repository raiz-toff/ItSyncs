/**
 * The checks' per-check shortcuts: indexes and caches built once for one check, where the answer
 * provably cannot differ from computing it afresh, because the ledger and the true state stand still
 * while one check runs. Each shortcut gives exactly the findings of the plain computation.
 *
 * One switch story with the checkpoint memo: a shortcut is taken only when the check is given the
 * kernel's checkpoint memo. `ScriptedRun({ checkpointMemo: false })`, and any caller that passes
 * `NO_MEMO` (as unit tests that edit a snapshot do), computes everything afresh, these shortcuts
 * included. Tests also turn single shortcuts off here, with the memo on, to prove each one alone on
 * runs with violations; nothing else changes these flags.
 */
import { type Memo, NO_MEMO } from "../memo.js";

export interface CheckShortcuts {
  /** INV-7: each device's queue items, by duty root and bytes, and its staged bytes, read once. */
  queueIndex: boolean;
  /** INV-7: the ledger's reads and recorded edits by device and duty root, and its crashes, read once. */
  recordingIndex: boolean;
  /** INV-2 and INV-7: each logical file's family of server files, found once. */
  familyCache: boolean;
}

export const CHECK_SHORTCUTS: CheckShortcuts = {
  queueIndex: true,
  recordingIndex: true,
  familyCache: true,
};

/** Whether a check given this memo takes this shortcut. */
export function shortcutOn(memo: Memo, name: keyof CheckShortcuts): boolean {
  return memo !== NO_MEMO && CHECK_SHORTCUTS[name];
}

/** Runs `body` with these shortcuts set, and puts back what was set before. */
export function withCheckShortcuts<T>(set: Partial<CheckShortcuts>, body: () => T): T {
  const before = { ...CHECK_SHORTCUTS };
  Object.assign(CHECK_SHORTCUTS, set);
  try {
    return body();
  } finally {
    Object.assign(CHECK_SHORTCUTS, before);
  }
}
