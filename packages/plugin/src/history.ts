/**
 * The history of one note inside Obsidian: the server's versions, read with the device's token, and a
 * version put back as this device's own edit. Putting back is offered only while the server has the
 * note as it is here, so the text it replaces is a version in the history too and nothing is lost.
 */
import {
  type ContentHash,
  JOURNAL_ENTRY_KINDS,
  type JournalEntryKind,
  REVISION_ORIGINS,
  type RevisionOrigin,
  sha256ContentHash,
  utf8Encode,
} from "@obsidockd/protocol";
import { type Clock, HISTORY, type HistoryEntryFacts, type HistoryFacts } from "@obsidockd/ui";
import type { FileLike } from "./api.js";
import type { ServerHistory } from "./device-reads.js";

export const TEXT_NOTE = /\.(md|txt)$/i;

/** Why the note can't be put back to an earlier version now, or null. */
export function restoreOff(
  path: string,
  local: { readonly file: FileLike | null; readonly text: string | null },
  unsent: readonly string[],
  serverHash: ContentHash | string | null,
): string | null {
  if (!TEXT_NOTE.test(path)) return HISTORY.notText;
  if (local.file === null || local.text === null) return HISTORY.notHere;
  const here = sha256ContentHash(utf8Encode(local.text));
  if (unsent.includes(path) || serverHash === null || here !== serverHash) return HISTORY.waits;
  return null;
}

const kindOf = (kind: string | null): JournalEntryKind =>
  JOURNAL_ENTRY_KINDS.find((each) => each === kind) ?? "edit";
const originOf = (origin: string): RevisionOrigin =>
  REVISION_ORIGINS.find((each) => each === origin) ?? "device";

/** The server's pages, as the history list of the interface reads them. */
export function historyFacts(
  history: ServerHistory,
  pages: readonly ServerHistory["versions"][],
  clock: Clock,
  off: string | null,
): HistoryFacts {
  const entries: HistoryEntryFacts[] = pages.flat().map((v) => ({
    id: v.revision,
    kind: kindOf(v.kind),
    origin: originOf(v.origin),
    deviceName: v.deviceName,
    atMs: v.atMs,
    sizeBytes: v.size,
    fromPath: v.fromPath,
    toPath: v.fromPath === null ? null : v.path,
    revision: v.revision,
    current: v.current,
    contentKept: v.contentKept,
  }));
  return {
    clock,
    path: history.path,
    deleted: history.deleted,
    sizeBytes: entries[0]?.sizeBytes ?? null,
    entries,
    moreToLoad: history.next !== null,
    restoreOff: off,
  };
}
