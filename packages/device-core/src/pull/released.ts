/**
 * Files a folder brings back when the rules include it again (owner decision I of 2026-11-22,
 * FR-045, FR-049, data-model `LocalExclusion`).
 *
 * An `excluded` record has one of two origins. The user moved the file out of the synced set and
 * the device sent a delete marked "moved out of the synced set" (FR-045): the server deleted that
 * file, so a local file found at the path is a new file. Or a pulled entry, or a reconcile
 * manifest, told the device about a server file at a path its rules exclude, and the device holds
 * none of it: such a record carries the revision it was told about (`pulled`). When the rules
 * include that path again, the record becomes a binding the device holds no content of (data-model
 * 3.2, `neverHeld`), so the fetch of the file's current revision by file ID downloads it (FR-049,
 * FR-051). A server answer that the file is deleted ends the binding; a current path elsewhere is
 * where the file is written; a current path the rules still exclude gets the record back
 * (`excludedCurrent` in fetch-current, rule 5). A local
 * file at the path is never overwritten: it is recorded as the user's own new file, as rule 2a
 * records a local file at the path a server file wants (`onLocalNew`, owner decision B).
 */
import type {
  Binding,
  ContentHash,
  FileId,
  LocalExclusion,
  LocalExclusionKind,
  RevisionRef,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import { isLive } from "../core.js";
import type { Draft } from "../mirror.js";
import { fileKey, lastItemOn } from "../queue/base-resolution.js";
import type { DeviceState } from "../state.js";
import { exclusionOf } from "../tables.js";
import { hasQueuedMove } from "./apply-entry.js";
import { followMissing, isMissing } from "./missing-path.js";

/** A record for a server file the device was told about at `path` and does not hold there. */
export function pulledExclusion(
  fileId: FileId,
  path: VaultPath,
  kind: LocalExclusionKind,
  told: { readonly revision: RevisionRef; readonly hash: ContentHash },
): LocalExclusion {
  return {
    fileId,
    path,
    kind,
    pulled: { base: told.revision, baseHash: told.hash },
  };
}

/**
 * A never-held file's binding gives way to an exclusion: the device holds nothing of it (FR-049
 * rule 5). Inside a page the binding stays as a tombstone whose `appliedSeq` is the entry's
 * sequence, as a held file's does when it leaves the synced set (`leaveSyncedSet`): the cursor
 * moves only once the page is done (FR-047), so a page cut short is delivered again, and without
 * the tombstone the device would apply the file's earlier entries a second time and bind it again
 * at a path the server no longer holds it at (FR-052 rule 1, INV-6; seed 130). The tombstone ends
 * once the cursor passes the entry (data-model 3.2). When the cursor already has, the binding is
 * removed at once.
 */
export function neverHeldGivesWay(draft: Draft, binding: Binding, seq: Seq): void {
  const cursor = draft.state.cursor?.seq ?? null;
  if (cursor !== null && seq <= cursor) {
    draft.removeBinding(binding.fileId);
    return;
  }
  draft.putBinding({
    ...binding,
    tombstone: true,
    needsCurrent: false,
    pending: null,
    appliedSeq: seq > binding.appliedSeq ? seq : binding.appliedSeq,
  });
}

/**
 * A pulled delete of a file the device holds only as an `excluded` record: the record of that
 * server file ends with it, so nothing is fetched for it when the rules include the path again.
 * A record of a file the user moved out (no `pulled`) is the device's own and stays. True when a
 * record was removed.
 */
export function endPulledExclusion(draft: Draft, file: FileId): boolean {
  const found = exclusionOf(draft.exclusions(), file);
  if (found === undefined || found.kind !== "excluded" || found.pulled === undefined) return false;
  // Owner ruling of 2026-12-01 (user-choices seed 110): an untouched local copy of it is not sent later.
  const copy = draft.excludedCopy(file) ?? { path: found.path, baseHash: found.pulled.baseHash };
  draft.putKeptCopy({ file, path: copy.path, contentHash: copy.baseHash, told: false });
  draft.removeExclusion(file);
  return true;
}

/**
 * Releases one `excluded` record whose path the rules no longer exclude. The record goes. A file
 * the device still has a live binding for (rule 5 kept it at its earlier revision) is marked to
 * take the server's current revision, unless the user's delete of it is queued; when that file is
 * missing (FR-119) its binding and missing item first follow to the record's path, the server's
 * path the exclusion kept it from (decision H), unless another file occupies it or the user's own
 * move of it is queued, which makes its path the user's (FR-050; seeds 793, 978). A record from a
 * pulled entry becomes a binding the device holds no content of, at the record's path, marked
 * needsCurrent; a tombstone the record outlived (a held file a pulled move took out of the synced
 * set) gives way to it and keeps its applied sequence. A record of the user's own move out leaves
 * nothing: a local file there is recorded as a new file (FR-045).
 */
export function releaseExclusion(
  draft: Draft,
  state: DeviceState,
  exclusion: LocalExclusion,
): void {
  draft.removeExclusion(exclusion.fileId);
  const found = draft.binding(exclusion.fileId);
  if (found !== null && isLive(found)) {
    const queue = draft.queue();
    if (lastItemOn(queue, fileKey(found.fileId))?.kind === "delete") return;
    const followed =
      isMissing(draft, found) && !hasQueuedMove(state, found.fileId)
        ? followMissing(draft, state, found, exclusion.path)
        : null;
    if (followed === null && found.needsCurrent) return;
    draft.putBinding({ ...(followed ?? found), needsCurrent: true });
    return;
  }
  if (exclusion.pulled === undefined) return;
  draft.putBinding({
    fileId: exclusion.fileId,
    path: exclusion.path,
    canonicalKey: state.settings.paths.canonicalKey(exclusion.path),
    base: exclusion.pulled.base,
    baseHash: exclusion.pulled.baseHash,
    heldContentSeq: 0n as Seq,
    lastAck: null,
    appliedSeq: found?.appliedSeq ?? (0n as Seq),
    needsCurrent: true,
    pending: null,
  });
}
