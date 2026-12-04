/**
 * The startup scan (FR-045, FR-119, FR-136).
 *
 * The in-memory event list does not survive a crash, so after every start the device rediscovers
 * each file's state. A bound file whose content differs from what the device last recorded is
 * recorded again, and so is the file of a queued create. A bound file that is absent becomes a
 * missing item: a scan never creates a delete.
 * A local file the device knows nothing about is recorded as a new file.
 */
import type {
  Binding,
  ContentHash,
  DeviceStoreSnapshot,
  FileId,
  LocalFileInfo,
  MissingItem,
  QueueItem,
  VaultPath,
} from "@obsidockd/protocol";
import {
  bindingOf,
  commitEffect,
  endJob,
  isLive,
  prependEvents,
  runEffects,
  startJob,
  storeOf,
} from "../core.js";
import { stampedMoves } from "../identity/shadow.js";
import { EMPTY_SHELF, shelve, shelved } from "../identity/shelf.js";
import { added, arrayOf, EMPTY_LIST } from "../list.js";
import { Draft } from "../mirror.js";
import type { DeviceState, PendingEvent, ScanJob } from "../state.js";
import { bindingsNaming, exclusionsAt, hasMissingItem, missingOf } from "../tables.js";
import { createFoundAbsent } from "./absent-creates.js";
import {
  createKey,
  fileKey,
  heldLocalHash,
  lastItemOn,
  latestLocalHash,
  localPathOfCreate,
  queuedCreateAt,
} from "./base-resolution.js";
import {
  contentWithheldAt,
  deleteHeld,
  endOfferedCopies,
  holderAt,
  holdsContentAtKey,
  intentPaths,
  isSyncedPath,
  liveCreateAt,
  missingAt,
  serverFileAt,
  subjectAt,
} from "./record.js";

export function startScan(
  state: DeviceState,
  included: readonly VaultPath[] | undefined = undefined,
  catchUp: true | undefined = undefined,
): DeviceState {
  const job: ScanJob = {
    kind: "scan",
    stage: "list",
    listed: [],
    files: [],
    at: 0,
    absent: EMPTY_LIST,
    present: EMPTY_LIST,
    changed: EMPTY_LIST,
    ...(included === undefined ? {} : { included }),
    ...(catchUp === undefined ? {} : { catchUp }),
  };
  return startJob(state, job, [{ kind: "vault-list" }]);
}

/** Paths an open intent may be changing. The intent's own resume decides them. */
function intentTouched(state: DeviceState): Set<VaultPath> {
  const out = new Set<VaultPath>();
  const store = storeOf(state);
  for (const intent of store.intents)
    for (const path of intentPaths(intent))
      if (!intent.waiting || !knownAt(store, path)) out.add(path);
  return out;
}

/**
 * True when a file is bound at `path` or a queued create holds it. A waiting group moves nothing
 * until what it waits for is gone, and a save at one of its paths is recorded at once
 * (`openIntentAt`, FR-144). So a scan records one whose event was lost, or that an exclusion kept
 * from being recorded: the group's retry records nothing for a file the device knows and would wait
 * for it for ever. That is a member at its own path (seed 2483, device C) and whatever the device
 * knows at a member's target (seed 3138, device B). A file at a member's target that nothing the
 * device knows names is still the retry's to decide.
 */
function knownAt(store: DeviceStoreSnapshot, path: VaultPath): boolean {
  return (
    bindingsNaming(store.bindings, path).some(isLive) || queuedCreateAt(store.queue, path) !== null
  );
}

/** A file bound where it stands while a waiting group is to move it. */
function waitingMember(store: DeviceStoreSnapshot, file: FileId): boolean {
  return store.intents.some((i) => i.waiting && i.steps?.some((step) => step.fileId === file));
}

/** The listing arrived, from `vault-list` or a `scan-result` input. */
export function onListed(state: DeviceState, files: readonly LocalFileInfo[]): DeviceState {
  const store = storeOf(state);
  const touched = intentTouched(state);
  const bound = store.bindings
    .filter(
      (b) =>
        isLive(b) && (b.pending === null || waitingMember(store, b.fileId)) && !touched.has(b.path),
    )
    .map((b) => b.fileId);
  const job: ScanJob = {
    kind: "scan",
    stage: "hash",
    listed: files.map((file) => file.path),
    files: bound,
    at: 0,
    absent: EMPTY_LIST,
    present: EMPTY_LIST,
    changed: EMPTY_LIST,
    ...(state.job?.kind === "scan" && state.job.included !== undefined
      ? { included: state.job.included }
      : {}),
    ...(state.job?.kind === "scan" && state.job.catchUp === true ? { catchUp: true as const } : {}),
  };
  return nextHash({ ...state, job });
}

function nextHash(state: DeviceState): DeviceState {
  const job = state.job as ScanJob;
  const file = job.files[job.at];
  if (file === undefined) return finishScan(state);
  const binding = bindingOf(storeOf(state), file);
  if (binding === null) return nextHash({ ...state, job: { ...job, at: job.at + 1 } });
  return startJob(state, job, [{ kind: "vault-hash", path: binding.path }]);
}

export function onScanHash(
  state: DeviceState,
  job: ScanJob,
  hash: ContentHash | null,
): DeviceState {
  const store = storeOf(state);
  const file = job.files[job.at] as FileId;
  const binding = bindingOf(store, file);
  let next: ScanJob = { ...job, at: job.at + 1 };
  if (binding !== null) {
    if (hash !== null) {
      const hashes = next.hashes ?? EMPTY_SHELF;
      const there = shelved(hashes, binding.path) ?? [];
      next = { ...next, hashes: shelve(hashes, binding.path, [...there, hash]) };
    }
    if (binding.leftover?.path === binding.path) {
      // The local file at the binding's path is a leftover the device wrote, not this file's
      // content, so neither its bytes nor its absence is a change (data-model 3.2 `leftover`).
    } else if (hash !== null && deleteHeld(store, binding)) {
      // The user deleted this file here and the server holds the delete (FR-074): what stands at
      // its path is another file, whatever its bytes are (decision BM). `finishScan` has it read.
      next = { ...next, newFiles: [...(next.newFiles ?? []), binding.path] };
    } else if (hash !== null && missingUnderAnother(store, binding)) {
      // The bytes at the path are another file's, so this file has not returned (FR-119).
    } else if (hash !== null && missingUnderCreate(store, binding)) {
      // The file at the path is the queued create's, so this file is still missing (decision X).
    } else if (hash !== null && missingBefore(state, store, job, binding)) {
      // A file stands at the path of a file recorded missing before a folder was included again,
      // or before this scan of a device that ran all along: the user's own new file (decisions I
      // and AA). `finishScan` records it as a create, and the missing file keeps its item.
      next = { ...next, newFiles: [...(next.newFiles ?? []), binding.path] };
    } else if (hash !== null && neverThere(store, binding, hash)) {
      // The missing file went to this path with the server's move: what stands there did not leave it.
      next = { ...next, newFiles: [...(next.newFiles ?? []), binding.path] };
    } else if (hash !== null && missingUnderRefusal(state, store, binding)) {
      // Another file's refusal withholds what stands at the path: nothing is recorded there.
    } else if (hash !== null && missingUnderFolderArrival(state, store, binding)) {
      // Decision AA (seed 1961): a folder the user moved while the device ran brought the file
      // there. `finishScan` records it as a create, and the missing file keeps its missing item.
      next = { ...next, newFiles: [...(next.newFiles ?? []), binding.path] };
    } else if (hash === null && binding.pending !== null) {
      // A waiting member found absent is its group's to decide (`retryGroup`, FR-144).
    } else if (hash === null) next = { ...next, absent: added(next.absent, file) };
    else {
      next = { ...next, present: added(next.present, file) };
      if (hash !== heldLocalHash(store.queue, fileKey(file), binding)) {
        next = { ...next, changed: added(next.changed, binding.path) };
      } else if (
        lastItemOn(store.queue, fileKey(file))?.kind === "delete" &&
        subjectAt(store, binding.path).kind === "none"
      ) {
        // User-choices seed 368: the device queued the file's delete, as when the user moved it out of
        // the synced set, so what stands at its path again is a new file, whatever its bytes are.
        next = { ...next, newFiles: [...(next.newFiles ?? []), binding.path] };
      }
    }
  }
  return nextHash({ ...state, job: next });
}

/**
 * FR-119 (seed 140): the file is recorded missing at its path, and another live binding holds that
 * path (`holderAt`): a file the device wrote or moved there because the path was empty. The bytes
 * the scan finds there are that file's. They are neither this file coming back nor a change of it,
 * so its missing item stays and nothing is recorded for it; the holder is scanned in its own turn.
 */
function missingUnderAnother(store: DeviceStoreSnapshot, binding: Binding): boolean {
  if (!missingAt(store, binding, binding.path)) return false;
  // Owner decision AA: a new file whose create the user queued there holds the path too.
  if (liveCreateAt(store.queue, binding.path) !== null) return true;
  const holder = holderAt(store, binding.path);
  return holder !== null && holder.fileId !== binding.fileId;
}

/**
 * Owner decision X of 2026-11-23: a bound file with a missing item whose path a live queued create
 * or, over an absent one, another file holds (`subjectAt`). The file a scan finds there is that
 * one's: the absent create this binding came from bound a missing file, and the file the user put at
 * the path is its own new file. So the bound file has not returned, and the bytes there are no
 * change of it (FR-119).
 */
function missingUnderCreate(store: DeviceStoreSnapshot, binding: Binding): boolean {
  if (missingOf(store.missing, binding.fileId)?.holdId !== null) return false;
  if (liveCreateAt(store.queue, binding.path) === null) return false;
  const subject = subjectAt(store, binding.path);
  return subject.kind !== "file" || subject.binding.fileId !== binding.fileId;
}

/**
 * A bound file with a missing item in the store when a scan that follows a rule change (a folder
 * included again) hashes it, at a path under a folder just included. The item is older than the
 * scan: this scan records missing items only when it ends. Without an inclusion the startup scan
 * still takes the file for that file returning (decision F2).
 *
 * A scan of a device that ran all along (no `catchUp`), as a rule change or a folder rename causes
 * one, takes no file at such a path for the missing file: the missing file left while the device was
 * not running, and what came to its path since, the user put there while it ran (FR-119, decision
 * AA). Its vault event may be gone, as when a blocked item withheld it (FR-044, seed 2831).
 */
function missingBefore(
  state: DeviceState,
  store: DeviceStoreSnapshot,
  job: ScanJob,
  binding: Binding,
): boolean {
  const included = job.included ?? [];
  const { paths } = state.settings;
  if (
    job.catchUp === true &&
    !included.some((folder) => folder === binding.path || paths.isAncestor(folder, binding.path))
  ) {
    return false;
  }
  return missingAt(store, binding, binding.path);
}

/**
 * FR-119, decision AA (user-choices seed 1160): a bound file recorded missing at a path it only followed the
 * server to (`followedMissing`), so it never stood there on this device. A file found there is the
 * user's new file, made while the device ran or was down; taken for the missing file it would become an
 * edit of it, and its deletion that file's delete. Content the device knows of the file is the file there,
 * as a reconcile binds it by hash.
 */
function neverThere(store: DeviceStoreSnapshot, binding: Binding, hash: ContentHash): boolean {
  if (!missingAt(store, binding, binding.path)) return false;
  if (store.state.followedMissing?.includes(binding.fileId) !== true) return false;
  return hash !== heldLocalHash(store.queue, fileKey(binding.fileId), binding);
}

/**
 * FR-044, FR-119 (seed 4432): a bound file recorded missing at its path, with no hold, where a
 * refusal of another file withholds what stands there (`savesWithheldAt`). What the user saves there
 * while the device runs is a new file (decision AA), and the refusal keeps it unrecorded, so after a
 * restart nothing tells it from the missing file returning. It stays withheld, as it was before the
 * restart, and the missing file keeps its item. The path is read again when the refusal ends.
 */
function missingUnderRefusal(
  state: DeviceState,
  store: DeviceStoreSnapshot,
  binding: Binding,
): boolean {
  return missingAt(store, binding, binding.path) && contentWithheldAt(state, binding.path);
}

/**
 * Owner decision AA (FR-119, seed 1961): a bound file recorded missing at its path before this
 * scan, with no hold, while a folder rename the running device received still waits that brought
 * what stands at that path from another one. The user moved the folder while the device ran, and a
 * file it brought there is not the missing file returning. No waiting event names the path itself,
 * so the waiting folder rename cannot record that file by its own rule (`arrivedOverMissing`), and
 * the scan records it as a new file, as for a folder included again (`missingBefore`). A
 * folder that only went away and came back brought the file that stood at the path all along,
 * which may be the missing file returned while the device was down (decision F2). The evidence is
 * the waiting events, never the bytes.
 */
function missingUnderFolderArrival(
  state: DeviceState,
  store: DeviceStoreSnapshot,
  binding: Binding,
): boolean {
  const { paths } = state.settings;
  let from = binding.path;
  for (let index = state.events.length - 1; index >= 0; index--) {
    const event = state.events[index] as PendingEvent;
    if (event.kind !== "rename") continue;
    if (event.toPath === from) {
      // A rename onto the path itself records the file by its own rule.
      if (from === binding.path) return false;
      from = event.path;
    } else if (paths.isAncestor(event.toPath, from)) {
      from = `${event.path}${from.slice(event.toPath.length)}` as VaultPath;
    }
  }
  if (from === binding.path) return false;
  return missingAt(store, binding, binding.path);
}

/**
 * Owner decision AA of 2026-11-23 on the scan's route (FR-119, seed 658). The paths where the scan
 * found a file at the path of a bound file already recorded missing there, with no hold, while a
 * vault event the running device received still waits that shows a file arriving at that path: a
 * create there, or a rename onto it. The user created or moved that file there while the device
 * ran, so it is not the missing file returning. The scan leaves the missing item and records
 * nothing for the path: the waiting event records the file by its own rule, as a new file or as
 * the moved file's move. A file put there while the device was down has no such event and is still
 * the missing file returning (decision F2), and so is one a waiting event only saves over.
 */
function arrivedOverMissing(
  state: DeviceState,
  store: DeviceStoreSnapshot,
  job: ScanJob,
): ReadonlySet<VaultPath> {
  const arrivals = new Set<VaultPath>();
  for (const event of state.events) {
    if (event.kind === "create") arrivals.add(event.path);
    else if (event.kind === "rename") arrivals.add(event.toPath);
  }
  const out = new Set<VaultPath>();
  if (arrivals.size === 0) return out;
  for (const file of arrayOf(job.present)) {
    const missing = missingOf(store.missing, file);
    if (missing === undefined || missing.holdId !== null || !arrivals.has(missing.path)) continue;
    if (bindingOf(store, file)?.path === missing.path) out.add(missing.path);
  }
  return out;
}

/**
 * Owner decision Q, FR-136 (seed 938): the paths of saves that still wait and came to their path
 * with a user's rename (`PendingEvent.cameFrom`). The bytes the scan finds there are that save's:
 * the arriving file's, whatever file is bound at the path, so the scan records no edit of the
 * bound file for them and the waiting save records them by its own rule (`replacedByArrival`).
 * The evidence is the waiting event, never the bytes.
 */
function savesCameWithRename(state: DeviceState): ReadonlySet<VaultPath> {
  const out = new Set<VaultPath>();
  for (const event of state.events) {
    if ((event.kind === "create" || event.kind === "modify") && event.cameFrom !== undefined) {
      out.add(event.path);
    }
  }
  return out;
}

function finishScan(state: DeviceState): DeviceState {
  const job = state.job as ScanJob;
  const store = storeOf(state);
  const draft = new Draft(store);
  for (const file of arrayOf(job.absent)) {
    const binding = bindingOf(store, file);
    if (binding === null) continue;
    if (lastItemOn(store.queue, fileKey(file))?.kind === "delete") continue;
    if (hasMissingItem(store.missing, file)) continue;
    // A file the device was told to fetch and never wrote is not missing: the fetch writes it.
    if (binding.needsCurrent && binding.lastAck === null && binding.heldContentSeq === 0n) continue;
    const item: MissingItem = { fileId: file, path: binding.path, holdId: null };
    draft.putMissing(item);
  }
  const arrivedOver = arrivedOverMissing(state, store, job);
  for (const file of arrayOf(job.present)) {
    const missing = missingOf(store.missing, file);
    // Decision AA: the file there arrived by a vault event that still waits, so it is another file.
    if (missing !== undefined && arrivedOver.has(missing.path)) continue;
    // FR-119: the file returned. A missing item that waits for the owner stays.
    if (missing !== undefined && missing.holdId === null) draft.removeMissing(file);
  }
  const touched = intentTouched(state);
  const known = new Set<VaultPath>(store.bindings.filter((b) => isLive(b)).map((b) => b.path));
  const cameWithRename = savesCameWithRename(state);
  const events: PendingEvent[] = arrayOf(job.changed)
    .filter((path) => !arrivedOver.has(path) && !cameWithRename.has(path))
    .map((path) => foundAt(state, path));
  for (const path of job.newFiles ?? []) events.push({ kind: "create", path, scanned: true });
  const changed = new Set(arrayOf(job.changed));
  const leftovers = new Set<VaultPath>();
  for (const b of store.bindings) if (b.leftover !== undefined) leftovers.add(b.leftover.path);
  for (const path of job.listed) {
    if (touched.has(path)) continue;
    if (leftovers.has(path)) continue;
    if (exclusionsAt(store.exclusions, path).length > 0) continue;
    if (contentWithheldAt(state, path)) continue;
    if (!isSyncedPath(state, path)) continue;
    if (queuedCreateAt(store.queue, path) !== null) {
      // FR-136: a save after the create was recorded may have been lost with the event list. The
      // recording reads and hashes the file, compares it with the newest content queued under the
      // create, and stages it before it queues an edit, so an unchanged file records nothing.
      if (!changed.has(path)) events.push(foundAt(state, path));
      continue;
    }
    if (known.has(path)) continue;
    events.push({ kind: "create", path, scanned: true });
  }
  // Owner decision X: the fact is durable, on the create's own queue item, in the scan's commit.
  for (const create of newlyAbsentCreates(state, job, touched)) {
    draft.putItem({ ...create, foundAbsent: true });
  }
  // FR-073: an offered-copy record ends when the listing has no file at its path, or the device
  // knows a file there (held content or a queued create), or the path is excluded.
  const listed = new Set<VaultPath>(job.listed);
  endOfferedCopies(
    draft,
    (record) =>
      !listed.has(record.path) ||
      exclusionsAt(store.exclusions, record.path).length > 0 ||
      queuedCreateAt(store.queue, record.path) !== null ||
      holdsContentAtKey(draft.bindings(), state.settings.paths.canonicalKey(record.path)),
  );
  // The record of a deleted file's local copy ends when no file stands at its path.
  draft.endKeptCopies((copy) => !listed.has(copy.path));
  // What a save left unread is listed here wherever it stands, or is gone.
  const { unreadSaves: _unread, ...work } = state.work;
  const scanned = prependEvents({ ...endJob(state), work }, events);
  return runEffects(scanned, commitEffect(draft.transaction()));
}

/**
 * The event a scan makes for a file it listed at the path of a queued create. When the create that
 * holds the path is recorded absent (`QueueItem.foundAbsent`), the listed file is another file than
 * that create's, put there while the device was down or brought by a renamed folder, and the event
 * says so: it is recorded as a new file, and no vault event arriving while it waits makes it the
 * create's file coming back (owner decision X of 2026-11-23).
 */
function foundAt(state: DeviceState, path: VaultPath): PendingEvent {
  const create = liveCreateAt(storeOf(state).queue, path);
  return create !== null && createFoundAbsent(state, create)
    ? { kind: "modify", path, found: true, scanned: true }
    : { kind: "modify", path, scanned: true };
}

/**
 * The queued creates whose local file the listing does not have and that are not yet recorded
 * absent (owner decision of 2026-11-22). The scan neither clears nor deletes anything for them
 * (FR-042, FR-045): the create is still sent, because its staged bytes are the user's work, and
 * the file it binds is then missing (FR-119). A path with a vault event received since the listing
 * is left out: a file is there again.
 */
/**
 * The paths a waiting vault event keeps out of the absent creates, as a file there again. The
 * user's delete (no `own` mark) counts: a file was there to delete, and the delete is recorded
 * against the create (decision AZ; seeds 39, 933). The echo of the device's own removal (`own`)
 * puts no file at its path, so it never makes an absent create's file present again (seed 101: the
 * vault's report of the device's own removal of a server file it had written at the vanished
 * create's path arrived while the scan ran, and was then taken for the user's delete of the
 * create).
 */
function touchedBy(event: PendingEvent): VaultPath[] {
  if (event.kind === "delete") return event.own === true ? [] : [event.path];
  return event.kind === "rename" ? [event.path, event.toPath] : [event.path];
}

function newlyAbsentCreates(
  state: DeviceState,
  job: ScanJob,
  touched: ReadonlySet<VaultPath>,
): QueueItem[] {
  const store = storeOf(state);
  const seen = new Set<VaultPath>(job.listed);
  const named = new Set<VaultPath>();
  for (const event of state.events) for (const path of touchedBy(event)) named.add(path);
  for (const path of named) seen.add(path);
  const changed = new Set(arrayOf(job.changed));
  const out: QueueItem[] = [];
  for (const item of store.queue) {
    if (item.kind !== "create" || item.status === "blocked") continue;
    // Recorded absent already: only a vault event showing its file back ends that, never a file a
    // scan lists at the path, which is another file (owner decision X of 2026-11-23).
    if (item.foundAbsent === true) continue;
    const path = localPathOfCreate(store.queue, item);
    if (path === null || touched.has(path)) continue;
    // A file the device wrote there from the server is not the create's (seed 83). A server file
    // recorded missing there has no local file, so a file listed at the path is not that file's:
    // the mark is durable and content found at a marked create's path is recorded as a new file
    // (decision X), so the create is marked only when a held file's local file really is there.
    // Not when the bytes the scan hashed at the path are the create's own newest content, or a
    // save of the path still waits as a vault event and the held file's bytes are no longer what
    // the device holds (seed 850): the file there is the user's, which the waiting event records
    // against the create, whatever file is bound there.
    const latest = latestLocalHash(store.queue, createKey(item.operationId), null);
    const hashed = job.hashes === undefined ? undefined : shelved(job.hashes, path);
    const own =
      hashed?.some((hash) => hash === latest) === true || (changed.has(path) && named.has(path));
    const other = !own && serverFileAt(store, path);
    // A waiting rename of a folder above the path took the file along: it is not absent.
    if (!other && underWaitingRename(state, path)) continue;
    if (movedByWaitingRename(state, item)) continue;
    // A file the user moved out of the synced set and the device keeps there unsynced is not the
    // create's file either, whatever lists or names the path (seed 309).
    const keptOut = exclusionsAt(store.exclusions, path).some(
      (e) => e.kind === "excluded" && e.pulled === undefined,
    );
    if (!seen.has(path) || other || keptOut) out.push(item);
  }
  return out;
}

/** A rename event still waiting names a folder above `path` as its source. */
function underWaitingRename(state: DeviceState, path: VaultPath): boolean {
  const { paths } = state.settings;
  return state.events.some(
    (event) => event.kind === "rename" && paths.isAncestor(event.path, path),
  );
}

/**
 * A rename event still waiting is stamped as moving the create's file on from where an earlier
 * rename had put it (`chainedFiles`): the file is not absent.
 */
function movedByWaitingRename(state: DeviceState, create: QueueItem): boolean {
  const left = (state.work.leftByRename ?? []).some(
    ({ ref }) => ref.kind === "queued" && ref.operationId === create.operationId,
  );
  if (!left) return false;
  return state.events.some(
    (event) =>
      event.kind === "rename" &&
      stampedMoves(state, event.mark, event.path, event.toPath).some(
        ({ named }) => named.kind === "queued" && named.operationId === create.operationId,
      ),
  );
}
