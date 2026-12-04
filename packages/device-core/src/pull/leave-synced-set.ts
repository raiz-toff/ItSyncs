/**
 * A pulled move into a folder the device excludes (owner decision H of 2026-11-22, FR-049,
 * machine-interface section 5.5 rule 5, data-model `LocalExclusion`).
 *
 * Another device moved a file this device holds into a folder this device's selective-sync rules
 * exclude. The device moves its local file there through the normal move intent, so its folders
 * match every other device's, and from then on the file is outside the synced set on this device:
 * the binding ends and an `excluded` exclusion is recorded at the new path, as when the user moves
 * a file into an excluded folder (FR-045). Later local edits stay local. The local copy is never
 * removed.
 *
 * The decision is taken in the commit that finishes the intent, so a crash at any earlier step
 * resumes the intent and reaches the same end state (data-model 3.6). Within a page the binding
 * becomes a tombstone whose `appliedSeq` is the move's sequence, so a page pulled again after a
 * crash skips the entries the device already applied, and the tombstone ends once the cursor passes
 * the move (data-model 3.2), as a pulled delete's does. When the cursor has already passed, as for a
 * fetch of the current revision, the binding is removed at once.
 */
import type {
  Binding,
  ContentHash,
  DeviceStoreSnapshot,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import { bindingOf, commitEffect, endJob, isLive, runEffects, startJob, storeOf } from "../core.js";
import { Draft } from "../mirror.js";
import { fileKey, itemsOnKey } from "../queue/base-resolution.js";
import { subjectAt } from "../queue/record.js";
import type { DeviceState, EntryJob, EntryRevision } from "../state.js";
import { exclusionOf } from "../tables.js";
import { exclusionFor, tombstoneSeq } from "./apply-entry.js";
import { pulledExclusion } from "./released.js";
import { putTombstone } from "./tombstone.js";

/** True when the device's own selective-sync rules exclude `path` (rule 5's `excluded`). */
export function excludedByRules(state: DeviceState, path: VaultPath): boolean {
  const rules = state.capabilities.rules;
  return rules !== null && !state.settings.capabilities.inSelectiveSync(rules, path);
}

/**
 * True when a pull would move a file the device holds at `from` into a folder its rules exclude:
 * the move is applied, and the file then leaves the synced set (decision H). A file already in an
 * excluded folder, as after the rules changed (FR-045, SP-039), is not one.
 */
export function pulledIntoExclusion(state: DeviceState, from: VaultPath, to: VaultPath): boolean {
  return from !== to && !excludedByRules(state, from) && excludedByRules(state, to);
}

/**
 * Ends the syncing of a file a pulled move has just placed at a path the rules exclude. `before` is
 * the binding as the intent found it and `moved` the binding with its pending values taken. Returns
 * true when the binding ended. A file with any queued item stays bound: nothing queued is cleared
 * (FR-042), and the file leaves once it is fetched again with nothing queued.
 */
export function leaveSyncedSet(
  state: DeviceState,
  store: Pick<DeviceStoreSnapshot, "queue">,
  draft: Draft,
  before: Binding,
  moved: Binding,
): boolean {
  if (!pulledIntoExclusion(state, before.path, moved.path)) return false;
  if (!endSyncingUnderExclusion(store, draft, moved)) return false;
  // The device put its own copy there. A pulled move out of the folder takes it back (`startCopy`).
  const { fileId, path, base, baseHash, heldContentSeq } = moved;
  draft.putExcludedCopy({ file: fileId, path, base, baseHash, heldContentSeq });
  return true;
}

/**
 * The user deleted or renamed what was at `path`: the device's own copies there, or in that folder,
 * are no longer where the device put them, and a file found there later is the user's.
 */
export function endCopiesUnder(draft: Draft, state: DeviceState, path: VaultPath): void {
  const { paths } = state.settings;
  const under = (copy: { readonly path: VaultPath }): boolean =>
    copy.path === path || paths.isAncestor(path, copy.path);
  draft.endExcludedCopies(under);
  draft.endKeptCopies(under);
}

type CopyJob = Extract<EntryJob, { stage: "copy" }>;

/**
 * Decision H (seed 592): a pulled entry gives a file that left the synced set a path the device
 * syncs. The local copy the device itself moved into the excluded folder goes with the file, as
 * every move of a held file does: it is the device's own copy, and left behind it would be sent as
 * a file the user made once the rules include the folder.
 *
 * The copy is the device's own only while its path still holds exactly the bytes the device put
 * there, the rules still exclude that path, and nothing else the device knows of stands there: no
 * file it holds, no queued create and no other file the user moved out of the synced set. Returns
 * the state with the hash of the copy's path asked for, or null when there is no such copy. The
 * entry starts again once the hash is known (`onCopyHash`).
 */
export function startCopy(
  state: DeviceState,
  seq: Seq,
  revisions: readonly EntryRevision[],
): DeviceState | null {
  const store = storeOf(state);
  for (const rev of revisions) {
    if (rev.role === "device-version" || rev.state !== "live") continue;
    const copy = store.state.excludedCopies?.find((c) => c.file === rev.file);
    const record = exclusionOf(store.exclusions, rev.file);
    if (copy === undefined || record?.pulled === undefined) continue;
    if (exclusionFor(state, rev) !== null) continue;
    const ended = bindingOf(store, rev.file);
    // An entry the tombstone answers is skipped, as in `startEntry` rule 1.
    if (ended !== null && (isLive(ended) || seq <= tombstoneSeq(ended))) continue;
    if (ended?.lastAck?.revisionId === rev.revision.revision) continue;
    const job: CopyJob = { kind: "entry", stage: "copy", file: rev.file };
    return startJob(state, job, [{ kind: "vault-hash", path: copy.path }]);
  }
  return null;
}

/**
 * The hash of the copy's path returned. The device's own untouched copy is bound again where it
 * stands, and the record ends, so the entry that starts again finds a file the device holds. For
 * anything else only the record of the copy ends: the file at its path is the user's, and the
 * entry is applied as for a file the device does not hold.
 *
 * The binding says what the copy is and nothing more. `base`, `baseHash` and `heldContentSeq` are
 * the revision whose bytes the copy holds. `appliedSeq` and `lastAck` are the tombstone's while it
 * stands, so the page's earlier entries stay applied; once the cursor has passed it they are 0 and
 * null, as for a released record (`releaseExclusion`): no entry is applied by binding the copy, and
 * none at or below the cursor can be delivered (INV-6, seed 570). `needsCurrent` is false, because
 * the entry that starts again decides the file, and nothing is pending. `putHolder` sets the local
 * write order.
 */
export function onCopyHash(
  state: DeviceState,
  job: CopyJob,
  hash: ContentHash | null,
): DeviceState {
  const store = storeOf(state);
  const done = endJob(state);
  const draft = new Draft(store);
  const copy = draft.excludedCopy(job.file);
  if (copy === null) return done;
  const own =
    hash === copy.baseHash &&
    excludedByRules(state, copy.path) &&
    subjectAt(store, copy.path).kind === "none" &&
    !draft.exclusions().some((e) => e.pulled === undefined && e.path === copy.path);
  draft.endExcludedCopies((c) => c.file === job.file);
  if (own) {
    draft.removeExclusion(job.file);
    draft.putHolder({
      fileId: job.file,
      path: copy.path,
      canonicalKey: state.settings.paths.canonicalKey(copy.path),
      base: copy.base,
      baseHash: copy.baseHash,
      heldContentSeq: copy.heldContentSeq,
      lastAck: draft.binding(job.file)?.lastAck ?? null,
      appliedSeq: draft.binding(job.file)?.appliedSeq ?? (0n as Seq),
      needsCurrent: false,
      pending: null,
    });
  }
  return runEffects(done, commitEffect(draft.transaction()));
}

/**
 * Ends the syncing, on this device, of a bound file at a path the rules exclude: the binding ends
 * and an `excluded` record names the revision held, so the file is fetched again when the rules
 * include the path (owner decision I). Used for a pulled move into an excluded folder, and for a
 * file whose local copy the user deleted under an exclusion, which creates no delete (FR-045,
 * owner decision AC of 2026-11-23). Returns true when the binding ended; a file with any queued
 * item stays bound (FR-042).
 */
export function endSyncingUnderExclusion(
  store: Pick<DeviceStoreSnapshot, "queue">,
  draft: Draft,
  moved: Binding,
): boolean {
  if (itemsOnKey(store.queue, fileKey(moved.fileId)).length > 0) return false;
  // The tombstone ends once the cursor passes the move (data-model 3.2): at once when it already
  // has, as after a fetch of the current revision outside a page.
  putTombstone(draft, { ...moved, tombstone: true, needsCurrent: false, pending: null });
  // The record names the revision held, so a release matches the local file to the same server
  // file (owner decision I, data-model `LocalExclusion`).
  draft.putExclusion(
    pulledExclusion(moved.fileId, moved.path, "excluded", {
      revision: moved.base,
      hash: moved.baseHash,
    }),
  );
  draft.removeMissing(moved.fileId);
  // Items that report the file's syncing end with it: it is no longer synced on this device.
  for (const item of draft.blocked()) {
    if (item.fileId === moved.fileId && item.operationId === null) draft.removeBlocked(item);
  }
  return true;
}
