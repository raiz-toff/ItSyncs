/**
 * Change recording (FR-019, FR-020, FR-045, FR-046, FR-119, FR-130, FR-136, FR-143, FR-144).
 *
 * Vault events wait in an ordered in-memory list. The machine records one change at a time, so a
 * file never has two recordings at once, and a later event for a file is processed only after the
 * earlier one has committed its queue item or ended with no change (FR-136).
 *
 * A content change is read with `vault-read`, hashed with `hash-content` outside the step, staged
 * under that hash with `stage-content`, and only then committed to the queue. The step that emits
 * the read also captures the operation's base and the content it was derived from, so a pull
 * applied later cannot change them. Deletes come only from a real delete event with the file
 * absent (FR-045), and a delete event at a path an open intent vacates or fills is kept until that
 * step settles (FR-130, FR-144).
 */
import {
  type Binding,
  type ContentHash,
  type DeviceEnv,
  type DeviceStoreSnapshot,
  type DeviceSyncState,
  type ExpectedContent,
  type FileId,
  type KeptCopy,
  type LocalFileInfo,
  type MissingItem,
  type OfferedCopy,
  type QueueFileRef,
  type QueueItem,
  type QueueMember,
  type QueueTarget,
  type Seq,
  toByteSize,
  toSafeCount,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { excludedAhead } from "../cold-start/common.js";
import {
  bindingAt,
  bindingForIntent,
  changeWork,
  commitEffect,
  endJob,
  isLive,
  neverHeld,
  newOperationId,
  nextPosition,
  prependEvents,
  runEffects,
  startJob,
  storeOf,
} from "../core.js";
import type { EventMark, Named } from "../identity/observer.js";
import {
  afterDelete,
  asked,
  type DeleteSays,
  deleteDecided,
  deleteSays,
  deleteTaken,
  echoNotAsked,
  markOf,
  renameDecided,
  saveRead,
  saveStarted,
  stampedLocal,
  stampedMoves,
  standsNowhere,
} from "../identity/shadow.js";
import { Draft } from "../mirror.js";
import { endCopiesUnder, endSyncingUnderExclusion } from "../pull/leave-synced-set.js";
import { blocksPath } from "../pull/occupied.js";
import { releaseExclusion } from "../pull/released.js";
import { putTombstone } from "../pull/tombstone.js";
import { boundTo, followPath, seqMax } from "../push/bind.js";
import { rowsBy } from "../row-index.js";
import type {
  ContentPlan,
  DeviceState,
  MadeOutside,
  OwnMove,
  OwnRemoval,
  PendingEvent,
  RecordJob,
} from "../state.js";
import {
  BLOCKED,
  bindingOfFile,
  bindingsAtKey,
  bindingsNaming,
  blockedOf,
  exclusionsAt,
  hasMissingItem,
  heldAt,
  missingOf,
  QUEUE,
  queuedItem,
} from "../tables.js";
import { createFoundAbsent } from "./absent-creates.js";
import {
  blockedCreateAt,
  createKey,
  type FileKey,
  fileKey,
  heldLocalHash,
  itemsOnKey,
  itemsOnKeys,
  itemsReferring,
  lastItemOn,
  latestLocalHash,
  localPathOfCreate,
  queuedCreatesAt,
  refusedCreates,
  withoutQueuedMember,
} from "./base-resolution.js";

// What a path names.

export type Subject =
  | { readonly kind: "file"; readonly binding: Binding }
  | { readonly kind: "queued"; readonly create: QueueItem }
  | { readonly kind: "none" };

/**
 * The position of the file's newest queued move when that move put the file onto `path` and no
 * later queued operation of the file is a move, delete or create, or -1. Content changes queued
 * after the move leave the file where the move put it (seed 60). It marks the file the user last
 * put at the path.
 */
function arrivedAt(queue: readonly QueueItem[], key: FileKey, path: VaultPath): number {
  const items = itemsOnKey(queue, key);
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i] as QueueItem;
    if (item.target.kind !== "members") {
      if (item.kind === "delete" || item.kind === "create") return -1;
      continue;
    }
    const onto = item.target.members.some(
      (member) =>
        member.toPath === path &&
        (member.target.kind === "file"
          ? fileKey(member.target.file)
          : createKey(member.target.operationId)) === key,
    );
    return onto ? item.position : -1;
  }
  return -1;
}

/**
 * The live binding at `path`. Two name one path only after a user's move onto a path the device
 * still had bound to another file whose local file had gone with no event the core could act on, as
 * with cloud eviction, or a delete whose check found the moved file already there (FR-130, FR-045).
 * The file the user moved there holds the path, so its content is never recorded as the other's.
 */
function bindingHeldAt(store: DeviceStoreSnapshot, path: VaultPath): Binding | null {
  const found = bindingAt(store.bindings, path);
  if (found === null || found.pending !== null) return found;
  let best = found;
  let bestAt = arrivedAt(store.queue, fileKey(found.fileId), path);
  for (const binding of bindingsNaming(store.bindings, path)) {
    if (!isLive(binding) || binding === found) continue;
    const at = arrivedAt(store.queue, fileKey(binding.fileId), path);
    const gone = deleteHeld(store, binding);
    // Seed 583: a file whose delete the user queued has no local file there; another file the
    // device holds there, wrote there because the path was empty, holds the path and its bytes.
    const deleted = deleteQueued(store, binding);
    const deletedBest = deleteQueued(store, best);
    if (deleted !== deletedBest && !neverHeld(deleted ? best : binding)) {
      if (deletedBest) {
        best = binding;
        bestAt = at;
      }
      continue;
    }
    if (
      gone !== deleteHeld(store, best)
        ? !gone
        : (heldOverMissing(store, binding, best, path) ?? holdsBefore(binding, at, best, bestAt))
    ) {
      best = binding;
      bestAt = at;
    }
  }
  return best;
}

/** True when the user deleted the file's local file and the delete is still its newest queued operation. */
function deleteQueued(store: DeviceStoreSnapshot, binding: Binding): boolean {
  return lastItemOn(store.queue, fileKey(binding.fileId))?.kind === "delete";
}

/**
 * FR-119 (seed 920): of two live bindings naming `path`, one is recorded missing there (its local
 * file went with no delete event) and the device holds the other, which it wrote or moved there
 * only because the path was empty. The bytes at the path are the held file's, also when the user's
 * queued move had put the missing file there last, so the held file comes first. Returns whether
 * `a` comes before `b` by this rule, or null when it does not decide: neither or both are missing
 * there, or the other file was never held.
 */
function heldOverMissing(
  store: DeviceStoreSnapshot,
  a: Binding,
  b: Binding,
  path: VaultPath,
): boolean | null {
  const missingThere = (binding: Binding): boolean => missingAt(store, binding, path);
  const aMissing = missingThere(a);
  const bMissing = missingThere(b);
  if (aMissing === bMissing) return null;
  const other = aMissing ? b : a;
  if (neverHeld(other)) return null;
  return bMissing;
}

/**
 * True when the file's delete is held on the server (`delete-held`, FR-074): the user deleted the
 * local file, and the binding stays, with its missing item naming the hold, only until the owner
 * decides. Such a file has no bytes at its path and claims none, so any other live binding naming
 * the path comes before it, even a file the device never held: the server may give the path to
 * another file meanwhile, and that file is fetched and written there (seed 98).
 */
export function deleteHeld(
  store: Pick<DeviceStoreSnapshot, "missing">,
  binding: { readonly fileId: FileId },
): boolean {
  const item = missingOf(store.missing, binding.fileId);
  return item !== undefined && item.holdId !== null;
}

/**
 * True when `a` holds a path before `b`, both live bindings naming it. A file the device holds
 * comes before one it never held (rule 2a, `neverHeld`), whose binding only names where that file
 * will go; then the file the user moved there last; then a file whose local copy is current before
 * one marked needsCurrent; then the file whose content the device established at the path last, by
 * its local write order (`localOrder`, `Draft.putHolder`): the device wrote or moved it there, bound
 * the local file it read there to it, or recorded the user's move of it there, after the other.
 * Server sequence numbers never decide this (seeds 8 and 218): a later acknowledgement says nothing
 * about whose bytes the device put at the path last. Only two bindings with no such record, as in
 * a store written before the field existed, are left to the store order.
 */
function holdsBefore(a: Binding, aAt: number, b: Binding, bAt: number): boolean {
  if (neverHeld(a) !== neverHeld(b)) return neverHeld(b);
  if (aAt !== bAt) return aAt > bAt;
  if (a.needsCurrent !== b.needsCurrent) return b.needsCurrent;
  return (a.localOrder ?? 0) > (b.localOrder ?? 0);
}

/**
 * The live binding whose file holds `path` on this device when several name it (`bindingHeldAt`).
 * Code that asks whose bytes a path holds reads this, never the first binding in store order.
 */
export function holderAt(store: DeviceStoreSnapshot, path: VaultPath): Binding | null {
  return bindingHeldAt(store, path);
}

/**
 * The queued create whose file holds `path` after its queued moves, of those whose newest queued
 * operation is not a delete: the one the user put there last, created there or moved there by its
 * newest operation. An earlier create there that the user deleted since no longer holds the path,
 * so a create the user made there afterwards does. Two live creates name one path only after a
 * user's move of one onto the path of the other, whose delete event's check found the moved file
 * there (FR-130); the moved file holds the path, as for bindings (`holdsBefore`).
 */
export function liveCreateAt(queue: readonly QueueItem[], path: VaultPath): QueueItem | null {
  let found: QueueItem | null = null;
  let foundAt = -1;
  for (const item of queuedCreatesAt(queue, path)) {
    const key = createKey(item.operationId);
    if (lastItemOn(queue, key)?.kind === "delete") continue;
    const at = Math.max(item.position, arrivedAt(queue, key, path));
    if (found === null || at > foundAt) {
      found = item;
      foundAt = at;
    }
  }
  return found;
}

/**
 * The file the device holds at `path`: a queued create whose file is there after its queued moves,
 * or a live binding. A file whose newest queued operation is a delete no longer occupies its path,
 * so a new file the user puts there is a new file. When two files name the path, the one the user
 * moved there last holds it (see `bindingHeldAt`).
 *
 * A recorded move only says where the user once put a file. Once the device found that file gone
 * from the path, the record holds the path over no file the device holds there, which it wrote or
 * moved there only because the path was empty: a queued create marked absent
 * (`QueueItem.foundAbsent`, `heldOverAbsentCreate`) as a bound file with a missing item
 * (`heldOverMissing`). Every reader asks this one function: recording, pulled entries (seed 2905),
 * the echo check of a rename and the scan. Nothing clears the mark (decision AH), and content the
 * user puts there is a new file (`newFilePlan`). The same file is what a user's rename from the path
 * moves and what a user's delete there deletes (FR-018, FR-045, seed 103).
 */
export function subjectAt(store: DeviceStoreSnapshot, path: VaultPath): Subject {
  const binding = bindingHeldAt(store, path);
  const file: Subject =
    binding !== null &&
    !neverHeld(binding) &&
    lastItemOn(store.queue, fileKey(binding.fileId))?.kind !== "delete"
      ? { kind: "file", binding }
      : { kind: "none" };
  const create = liveCreateAt(store.queue, path);
  if (create === null) return file;
  if (create.foundAbsent === true) {
    const held = heldOverAbsentCreate(store, path);
    if (held !== null) return { kind: "file", binding: held };
  }
  if (file.kind === "file" && heldOverCreate(store, file.binding, create, path)) return file;
  return { kind: "queued", create };
}

/**
 * Whether a held file bound at `path` holds it over a live queued create there: the user's move
 * that put a file there last decides, and without one a file the device holds only from the server
 * holds it. The device writes a server file only where the create's file is absent, so its own
 * write there is never that file coming back (seed 83, FR-119).
 */
function heldOverCreate(
  store: DeviceStoreSnapshot,
  binding: Binding,
  create: QueueItem,
  path: VaultPath,
): boolean {
  const createArrived = arrivedAt(store.queue, createKey(create.operationId), path);
  const fileArrived = arrivedAt(store.queue, fileKey(binding.fileId), path);
  if (fileArrived > createArrived) return true;
  return createArrived < 0 && writtenFromServer(binding);
}

/**
 * A live binding whose content the device holds only because it wrote the server's bytes: never
 * acknowledged as this device's change, and not a file it was only told about (`neverHeld`).
 */
export function writtenFromServer(binding: Binding): boolean {
  return isLive(binding) && binding.lastAck === null && !neverHeld(binding);
}

/**
 * Another file than `except` stands at `path` that the device holds only from the server
 * (`writtenFromServer`): one and the same file is not being written, has no missing item and has
 * a newest queued operation that is not a delete, so its local file really is there by the device's
 * own records. A server file recorded missing there has no local file, nor has one the user
 * deleted, so the file a create was saved or moved as there is the create's own (owner decision AA;
 * seeds 502 and 309). Taking a create for absent leaves the user's file at the path belonging to no
 * file, to be recorded and sent again as a new one.
 */
export function serverFileAt(
  store: Pick<DeviceStoreSnapshot, "bindings" | "queue" | "missing">,
  path: VaultPath,
  except: Binding["fileId"] | null = null,
): boolean {
  return bindingsNaming(store.bindings, path).some(
    (b) =>
      b.fileId !== except &&
      b.pending === null &&
      writtenFromServer(b) &&
      !hasMissingItem(store.missing, b.fileId) &&
      lastItemOn(store.queue, fileKey(b.fileId))?.kind !== "delete",
  );
}

function asNamed(subject: Subject): Named | null {
  if (subject.kind === "file") return { kind: "file", file: subject.binding.fileId };
  if (subject.kind === "queued") return { kind: "queued", operationId: subject.create.operationId };
  return null;
}

/** The file the device takes to stand at `path` (data-model 3.11). */
export function namedAt(store: DeviceStoreSnapshot, path: VaultPath): Named {
  return asNamed(newFileOverMissing(store, subjectAt(store, path), path)) ?? { kind: "new" };
}

/** `subjectAt`, compared with what the seen map says stands there. */
export function subjectSeen(state: DeviceState, site: string, path: VaultPath): Subject {
  const subject = subjectAt(storeOf(state), path);
  return asked(state, site, path, subject, asNamed(subject));
}

/** True when the path is one this device syncs. A path the server will refuse is still recorded. */
export function isSyncedPath(state: DeviceState, path: VaultPath): boolean {
  const { paths, capabilities } = state.settings;
  if (paths.check(path).ok && !paths.inSyncedSet(path)) return false;
  const rules = state.capabilities.rules;
  return rules === null || capabilities.inSelectiveSync(rules, path);
}

/** Every path an intent writes, vacates or passes through. */
export function intentPaths(intent: VaultIntent): VaultPath[] {
  const out: VaultPath[] = [intent.path];
  if (intent.toPath !== null) out.push(intent.toPath);
  for (const step of intent.steps ?? []) {
    out.push(step.fromPath, step.toPath);
    if (step.temporaryPath !== null) out.push(step.temporaryPath);
  }
  return out;
}

/**
 * An intent whose step may still be moving a file away from `path` or onto it. A waiting group and
 * an intent awaiting a conflict copy are not in flight: the device decides events at their paths
 * from their durable records straight away (FR-144).
 */
export function openIntentAt(store: DeviceStoreSnapshot, path: VaultPath): VaultIntent | null {
  for (const intent of store.intents) {
    if (intent.waiting || intent.awaitingCopy) continue;
    if (intentPaths(intent).includes(path)) return intent;
  }
  return null;
}

/**
 * Whether `intent` is the write of `binding`'s file that waits for a conflict copy: the binding
 * carries that write's pending values, which keep naming the path the write is at when the user
 * moves the file away from it.
 */
export function awaitsCopyOf(intent: VaultIntent, binding: Binding): boolean {
  const { pending } = binding;
  return (
    intent.fileId === binding.fileId &&
    intent.awaitingCopy &&
    intent.action === "write" &&
    isLive(binding) &&
    pending !== null &&
    pending.path === intent.path &&
    pending.baseHash === intent.contentHash
  );
}

/**
 * A write waits for a conflict copy of the bytes at `path` (FR-125). Not one whose file the user has
 * moved away from the path since: its bytes went with the file, and what stands there now is
 * another file's (seeds 3979, 5899).
 */
export function awaitsCopyAt(
  store: Pick<DeviceStoreSnapshot, "bindings" | "intents">,
  path: VaultPath,
): boolean {
  return store.intents.some(
    (intent) =>
      intent.awaitingCopy &&
      (intent.path === path || intent.toPath === path) &&
      (bindingForCopy(store, intent)?.path ?? intent.path) === intent.path,
  );
}

/** The binding whose write `intent` waits for a conflict copy, if it does (`awaitsCopyOf`). */
function bindingForCopy(
  store: Pick<DeviceStoreSnapshot, "bindings">,
  intent: VaultIntent,
): Binding | undefined {
  const { fileId } = intent;
  const binding =
    fileId === undefined || fileId === null ? undefined : bindingOfFile(store.bindings, fileId);
  return binding !== undefined && awaitsCopyOf(intent, binding) ? binding : undefined;
}

function newItem(
  env: DeviceEnv,
  store: DeviceStoreSnapshot,
  fields: Pick<QueueItem, "kind" | "target" | "base" | "derivedFromHash" | "derivedFromPath"> &
    Partial<Pick<QueueItem, "contentHash" | "contentSize" | "movedOutOfSyncedSet">>,
): QueueItem {
  return {
    operationId: newOperationId(env),
    position: nextPosition(store),
    kind: fields.kind,
    status: "recorded",
    target: fields.target,
    base: fields.base,
    contentHash: fields.contentHash ?? null,
    contentSize: fields.contentSize ?? null,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: fields.derivedFromHash,
    derivedFromPath: fields.derivedFromPath,
    staleRounds: toSafeCount(0),
    movedOutOfSyncedSet: fields.movedOutOfSyncedSet ?? false,
    fromQueuedOperation: false,
  };
}

/**
 * Takes a file out of every intent it belongs to and drops its pending values (FR-144). A group
 * left with no step is removed.
 */
export function leaveIntents(draft: Draft, file: FileId): void {
  const binding = draft.binding(file);
  for (const intent of draft.intents()) {
    if (intent.steps !== null) {
      if (!intent.steps.some((step) => step.fileId === file)) continue;
      const steps = intent.steps.filter((step) => step.fileId !== file);
      if (steps.length === 0) draft.removeIntent(intent.intentId);
      else {
        const nextStep = Math.min(intent.nextStep, steps.length);
        draft.putIntent({ ...intent, steps, nextStep: toSafeCount(nextStep) });
      }
    } else if (
      binding !== null &&
      binding.pending !== null &&
      intent.fileId === file &&
      (intent.path === binding.path || awaitsCopyOf(intent, binding))
    ) {
      draft.removeIntent(intent.intentId);
    }
  }
  if (binding !== null && binding.pending !== null) draft.putBinding({ ...binding, pending: null });
}

/**
 * The server refused a create (FR-044), so no server file will ever exist for it. A move of other
 * files that also names it loses only its member and goes on to be sent (FR-026, FR-143): a folder
 * move left with one member becomes a move. An operation on the refused file alone can never be
 * sent, so it is kept blocked with the create, neither sent nor withdrawn, until the user's fix or
 * delete clears it. Call it after the create itself is marked blocked.
 */
export function blockRefusedCreate(draft: Draft, create: QueueItem): void {
  for (const later of itemsReferring(draft.queue(), create.operationId)) {
    if (later.status === "blocked") continue;
    const rest = withoutQueuedMember(later, create.operationId);
    draft.putItem(rest ?? { ...later, status: "blocked" });
  }
}

/**
 * Clears a refused create whose file the user deleted, renamed or moved, with everything that
 * names it (FR-143, FR-044). A move of other files that also names it keeps its other members.
 * Only the create's own blocked item is cleared: another blocked item at that path stays.
 */
export function clearRefusedCreate(draft: Draft, create: QueueItem): void {
  const hashes: (ContentHash | null)[] = [create.contentHash];
  for (const later of itemsReferring(draft.queue(), create.operationId)) {
    const rest = withoutQueuedMember(later, create.operationId);
    if (rest !== null) {
      draft.putItem(rest);
      continue;
    }
    draft.removeItem(later.operationId);
    hashes.push(later.contentHash, later.deviceVersionHash);
  }
  draft.removeItem(create.operationId);
  for (const item of rowsBy(draft.blocked(), BLOCKED, "operation", create.operationId)) {
    draft.removeBlocked(item);
  }
  for (const hash of hashes) draft.dropStagedIfUnused(hash);
}

const PATH_REFUSALS: readonly string[] = ["path-collision", "path-rejected", "not-representable"];

/**
 * Whether `item` stands for an operation of its file the server refused for its path, the item only
 * an acknowledged fix of the path ends (`clearFixedRefusals`, FR-044, owner decision B2).
 */
export function isPathRefusalItem(item: ReturnType<Draft["blocked"]>[number]): boolean {
  return (
    item.fileId !== null &&
    item.operationId !== null &&
    item.targetPath === null &&
    PATH_REFUSALS.includes(item.reason)
  );
}

/**
 * Whether `file` has a blocked item for an operation the server refused for its path, the item
 * `clearFixedRefusals` clears. While it stands the device keeps the file where the user put it, so
 * an acknowledgement naming another current path does not move it (FR-044, owner decision of
 * 2026-11-22: only a fix of the path ends the refusal).
 */
export function refusedPathStands(draft: Draft, file: FileId): boolean {
  return blockedOf(draft.blocked(), file).some(
    (item) =>
      item.operationId !== null && item.targetPath === null && PATH_REFUSALS.includes(item.reason),
  );
}

/**
 * The server acknowledged `fix`, a later move, folder move or delete of each of `files` (FR-044).
 * Each file's blocked items for an operation the server refused are cleared, wherever they are
 * (data-model 3.5: "The fix is acknowledged"), and a refused operation left with no blocked item is
 * cleared from the queue with its staged content (data-model section 5.1: blocked items "stay in
 * the store until a later fix is acknowledged"). Returns the paths the cleared items were at: a
 * change there was not recorded while the item stood for the path, so the caller reads them again.
 */
export function clearFixedRefusals(
  draft: Draft,
  fix: QueueItem,
  files: readonly FileId[],
): VaultPath[] {
  const cleared: VaultPath[] = [];
  const operations = new Set<QueueItem["operationId"]>();
  for (const item of draft.blocked()) {
    if (item.fileId === null || !files.includes(item.fileId)) continue;
    if (item.operationId === null || item.operationId === fix.operationId) continue;
    if (item.targetPath !== null || !PATH_REFUSALS.includes(item.reason)) continue;
    draft.removeBlocked(item);
    cleared.push(item.path);
    operations.add(item.operationId);
  }
  for (const operationId of refusedMovesOf(draft, fix, files)) operations.add(operationId);
  endRefusedOperations(draft, operations, files);
  return cleared;
}

/**
 * Ends the refused queued operations in `operations` that no blocked item stands for any more, and
 * takes `files` out of those that still stand for other members.
 */
function endRefusedOperations(
  draft: Draft,
  operations: ReadonlySet<QueueItem["operationId"]>,
  files: readonly FileId[],
): void {
  for (const operationId of operations) {
    const refused = draft.item(operationId);
    if (refused === null || refused.status !== "blocked") continue;
    if (rowsBy(draft.blocked(), BLOCKED, "operation", operationId).length > 0) {
      // The operation stands for its other members. It no longer names the files whose refusal
      // ended: a queued item on a file's key holds back its fetch (`canFetch`), and a file left at
      // the path the user put it with no item and no queued operation is explained by nothing.
      const rest = withoutMembers(refused, files);
      if (rest !== refused) draft.putItem(rest);
      continue;
    }
    draft.removeItem(operationId);
    draft.dropStagedIfUnused(refused.contentHash);
    draft.dropStagedIfUnused(refused.deviceVersionHash);
  }
}

/**
 * BT with decision AV (user-choices seed 539): a pulled delete ended the file's binding while the user's
 * move of it still waited, and the file now comes back as one the device did not hold. That move was of
 * the file the delete took (the delete wins): left in the queue it would keep the new binding from the
 * paths the server gives the file, and be sent as a move of a file the user has not moved since. Only
 * a move never sent: a sent one keeps its fields and its answer (FR-020).
 */
export function dropMovesOfEndedFile(draft: Draft, file: FileId): void {
  for (const item of rowsBy(draft.queue(), QUEUE, "member", fileKey(file))) {
    if (item.status !== "recorded" || item.target.kind !== "members") continue;
    if (item.kind !== "move" && item.kind !== "folder-move") continue;
    const rest = withoutMembers(item, [file]);
    if (rest === item) continue;
    if (rest.target.kind === "members" && rest.target.members.length > 0) draft.putItem(rest);
    else draft.removeItem(item.operationId);
  }
}

/** `item` without the members that name one of `files`; `item` itself when it names none. */
function withoutMembers(item: QueueItem, files: readonly FileId[]): QueueItem {
  if (item.target.kind !== "members") return item;
  const kept = item.target.members.filter(
    (m) => !(m.target.kind === "file" && files.includes(m.target.file)),
  );
  if (kept.length === item.target.members.length) return item;
  return { ...item, target: { ...item.target, members: kept } };
}

/**
 * The refused moves and folder moves of `files` still queued as blocked, other than `fix`. Blocked
 * items are keyed by path, so a later refusal of the same file at the same path replaces the item of
 * an earlier one; the earlier move is still the user's refused choice for that file, and the fix of
 * the path ends it too (FR-044, data-model 3.5). A move blocked behind a refused create names the
 * create, not a file, and is not counted.
 */
function refusedMovesOf(
  draft: Draft,
  fix: QueueItem,
  files: readonly FileId[],
): QueueItem["operationId"][] {
  const out: QueueItem["operationId"][] = [];
  for (const item of itemsOnKeys(draft.queue(), files.map(fileKey))) {
    if (item.status !== "blocked" || item.operationId === fix.operationId) continue;
    if (item.kind !== "move" && item.kind !== "folder-move") continue;
    if (item.target.kind !== "members") continue;
    const members = item.target.members;
    if (!members.every((m) => m.target.kind === "file")) continue;
    if (members.some((m) => m.target.kind === "file" && files.includes(m.target.file))) {
      out.push(item.operationId);
    }
  }
  return out;
}

/**
 * A folder move the server refused under FR-033, because a target is outside the vault's synced
 * set, is split by this device's own path policy and selective-sync rules, the check a rename uses
 * (FR-033, FR-044, FR-045). Each member whose target is outside becomes a delete of its file marked
 * "moved out of the synced set", with the base the folder move named for it, so it passes through
 * the delete guard on the server; its local file stays where the user put it, recorded as excluded
 * as `leaveSyncedSet` records it. The members whose targets are inside are sent again as one folder
 * move of just those members, with the bases the folder move named, so they keep their file IDs and
 * history. Every resent part takes the folder move's queue position, so every operation recorded on
 * a member afterwards still follows it (FR-026), and is frozen: its bases came from a sent
 * operation, not from FR-026. The folder move is replaced by its parts in the same commit (FR-143).
 *
 * Returns the parts put in `draft`, or null with `draft` unchanged when this device finds no target
 * outside the synced set: its policy and the server's disagree, so nothing is guessed and the caller
 * blocks the folder move. A resent folder move refused again the same way has only inside members,
 * so it is blocked rather than resent in a loop.
 */
export function resendRefusedFolderMove(
  draft: Draft,
  state: DeviceState,
  env: DeviceEnv,
  folderMove: QueueItem,
): QueueItem[] | null {
  const target = folderMove.target;
  if (target.kind !== "members") return null;
  // A folder move is sent only once every member names a file the server knows.
  const members = target.members.filter((m) => m.target.kind === "file" && m.base !== null);
  const outside = members.filter((m) => !isSyncedPath(state, m.toPath));
  if (outside.length === 0) return null;
  const inside = members.filter((m) => isSyncedPath(state, m.toPath));
  const before = draft.queue().filter((q) => q.position < folderMove.position);
  const store = { ...draft.base, queue: draft.queue() };
  draft.removeItem(folderMove.operationId);
  const out: QueueItem[] = [];
  if (inside.length > 0) {
    const item: QueueItem = {
      ...newItem(env, store, {
        kind: "folder-move",
        target: { kind: "members", members: inside },
        base: null,
        derivedFromHash: null,
        derivedFromPath: folderMove.derivedFromPath,
      }),
      position: folderMove.position,
      status: "frozen",
    };
    draft.putItem(item);
    out.push(item);
  }
  for (const member of outside) {
    if (member.target.kind !== "file" || member.base === null) continue;
    const file = member.target.file;
    const binding = draft.binding(file);
    leaveIntents(draft, file);
    draft.removeMissing(file);
    if (binding?.path === member.toPath) {
      draft.putExclusion({ fileId: file, path: member.toPath, kind: "excluded" });
    }
    const item: QueueItem = {
      ...newItem(env, store, {
        kind: "delete",
        target: { kind: "file", file },
        base: member.base,
        derivedFromHash: latestLocalHash(before, fileKey(file), binding),
        derivedFromPath: null,
        movedOutOfSyncedSet: true,
      }),
      position: folderMove.position,
      status: "frozen",
    };
    draft.putItem(item);
    out.push(item);
  }
  return out;
}

// Content changes.

/**
 * The bound file whose local file stands at `path` while the queued create there is absent: one
 * the device wrote there from the server, or one it already held and moved there itself when the
 * server moved the file (seed 542). An absent create never holds a path over a file the device
 * holds there: the bytes at the path are that file's. A file never held, one with a missing item
 * and one whose delete is queued have no local file there, so they hold nothing.
 */
export function heldOverAbsentCreate(store: DeviceStoreSnapshot, path: VaultPath): Binding | null {
  const bindings = bindingsNaming(store.bindings, path).filter(
    (b) =>
      isLive(b) &&
      b.pending === null &&
      !neverHeld(b) &&
      !hasMissingItem(store.missing, b.fileId) &&
      lastItemOn(store.queue, fileKey(b.fileId))?.kind !== "delete",
  );
  return bindingHeldAt({ ...store, bindings }, path);
}

/**
 * Decision AM (2026-11-24), FR-044: a blocked item withholds only the saves of the file it names
 * (decision B2 stands for that file). An item naming no file is a refused local create's and
 * withholds the saves at its path. A save of another file standing at the path, or onto that
 * file's own queued create, is recorded as usual, so the user's content reaches the server.
 * Content at a path where no file is known (`none`) stays withheld by any item there, as before,
 * except under decision AY (2026-11-28): withholding waits for the refused file's situation to
 * resolve and never lasts forever. An item whose file is bound at another path stops withholding
 * once the file's own move away from the item's path is itself refused (a blocked queued move of
 * that file with a member derived from the path), since nothing will acknowledge it (seed 289).
 * While that move can still be decided, the item keeps withholding. It also stops once the move
 * away was decided some other way (answered `move-stale`, which clears it) and no queued move of
 * the file is left to decide: where the file is bound is then settled, and nothing of its own
 * can take it back to the item's path (seed 641). While any move of the file is still queued
 * and not refused, the item keeps withholding (seed 133). Nor does an item withhold a new file's
 * save once the user's delete of its file is held on the server (FR-074, decision BM): the refusal
 * and the held delete concern the old file only, which is gone from the device, and the owner who
 * decides about it may never do so (seed 2228). Nor does an item of a file the device reports
 * missing at the path (decision BO): what the user saves there is a new file, and the missing file
 * may stay missing for as long as its refusal stands (`goneFrom`, seed 2882).
 */
export function savesWithheldAt(
  store: Pick<DeviceStoreSnapshot, "blocked" | "bindings" | "queue" | "missing">,
  path: VaultPath,
  subject: Subject,
): boolean {
  return rowsBy(store.blocked, BLOCKED, "path", path).some(
    (b) =>
      blocksPath(b, path) &&
      (b.fileId === null ||
        (subject.kind === "none" &&
          !refusedAwayFrom(store, b.fileId, path, b.operationId) &&
          !goneFrom(store, b.fileId, path)) ||
        (subject.kind === "file" && subject.binding.fileId === b.fileId)),
  );
}

/**
 * True when `file` is bound at another path than `path` and none of its own queued work can take
 * it back there (decision AY). Either its move away from `path` is a blocked queued move: it
 * carries its own blocked item and will never be acknowledged (seed 289). Or the item at `path`
 * records a refused move of the file onto `path` (blocked, still queued) and every queued move of
 * the file is blocked: the move away was decided without clearing the item, as a `move-stale`
 * answer does, and no move of the file waits for a decision, so where the file is bound is
 * settled (seed 641). So it is when the item records such a refused move without being at its
 * target, as when the user had moved the file on before the answer came (user-choices seed 460). A
 * blocked move never runs again. One queued move of the file that is not
 * blocked, whatever paths it names, leaves the file's place undecided: its answer can still move
 * the file, so the item keeps withholding (seed 133).
 */
function refusedAwayFrom(
  store: Pick<DeviceStoreSnapshot, "bindings" | "queue">,
  file: FileId,
  path: VaultPath,
  operationId: QueueItem["operationId"] | null,
): boolean {
  const bound = bindingOfFile(store.bindings, file);
  if (bound === undefined || !isLive(bound) || bound.path === path) return false;
  const moves = queuedMovesOf(store.queue, file);
  if (moves.some((m) => m.blocked && m.derivedFromPath === path)) return true;
  return (
    moves.every((m) => m.blocked) &&
    moves.some((m) => m.toPath === path || m.operationId === operationId)
  );
}

/**
 * Create events for the new files a folder rename took along whose saves were withheld where they
 * stood: at the path of a refusal item of a file the user deleted there, whose delete is queued or
 * held on the server. Where the folder put such a file no item withholds it (decision BM).
 */
function withheldUnder(
  state: DeviceState,
  store: DeviceStoreSnapshot,
  from: VaultPath,
  to: VaultPath,
  except: readonly VaultPath[],
): PendingEvent[] {
  const { paths } = state.settings;
  const out: PendingEvent[] = [];
  for (const item of store.blocked) {
    const { fileId, path } = item;
    if (fileId === null || !blocksPath(item, path) || !paths.isAncestor(from, path)) continue;
    const deleted =
      lastItemOn(store.queue, fileKey(fileId))?.kind === "delete" || deleteHeld(store, { fileId });
    if (!deleted || except.includes(path)) continue;
    const at = renamedPath(path, from, to);
    if (!out.some((event) => event.path === at)) out.push({ kind: "create", path: at });
  }
  return out;
}

interface QueuedMove {
  readonly operationId: QueueItem["operationId"];
  readonly blocked: boolean;
  readonly toPath: VaultPath;
  readonly derivedFromPath: VaultPath | null;
}

/** Each queued move member that names `file`, with whether its operation is blocked. */
function queuedMovesOf(queue: DeviceStoreSnapshot["queue"], file: FileId): QueuedMove[] {
  const out: QueuedMove[] = [];
  for (const q of rowsBy(queue, QUEUE, "member", fileKey(file))) {
    if (q.target.kind !== "members") continue;
    for (const m of q.target.members) {
      if (m.target.kind !== "file" || m.target.file !== file) continue;
      out.push({
        operationId: q.operationId,
        blocked: q.status === "blocked",
        toPath: m.toPath,
        derivedFromPath: m.derivedFromPath,
      });
    }
  }
  return out;
}

/**
 * True when the device reports `binding`'s file missing at `path`: its local file went with no
 * delete event (FR-119). A missing item that waits for the owner's decision on a held delete
 * (FR-074) is not one.
 */
export function missingAt(
  store: Pick<DeviceStoreSnapshot, "missing">,
  binding: { readonly fileId: FileId },
  path: VaultPath,
): boolean {
  const item = missingOf(store.missing, binding.fileId);
  return item !== undefined && item.holdId === null && item.path === path;
}

/**
 * The bound file has no local file at `path` and waits for someone's decision: the device reports it
 * missing there (decision AA), or the server holds the user's delete of it (FR-074). Content that
 * comes to the path is a new file's, and an item of the gone file withholds none of it (decisions BM
 * and BO).
 */
export function goneFrom(
  store: Pick<DeviceStoreSnapshot, "missing">,
  fileId: FileId,
  path: VaultPath,
): boolean {
  return deleteHeld(store, { fileId }) || missingAt(store, { fileId }, path);
}

/**
 * Owner decision AA (2026-11-23, seeds 228, 9): content the running device finds at the path of a
 * bound file it reports missing there is not that file's. The user saved or moved another file
 * onto the path, so it is a new file: recorded as a create, or as an edit of the create the user
 * already queued there, never as an edit of the missing file, which keeps its missing item until
 * it is fetched again or the user decides (FR-119, FR-045). A file found there by the startup scan
 * is still that file returning (owner decision F2), unless a queued create holds the path.
 *
 * A file whose delete the server holds counts too, whatever the event is (FR-074, seeds 69, 1921):
 * the user deleted its local file, so what stands at its path while the owner decides is a new file.
 */
function newFileOverMissing(
  store: DeviceStoreSnapshot,
  subject: Subject,
  path: VaultPath,
): Subject {
  if (subject.kind !== "file") return subject;
  const { binding } = subject;
  if (!goneFrom(store, binding.fileId, path)) return subject;
  const create = liveCreateAt(store.queue, path);
  return create === null ? { kind: "none" } : { kind: "queued", create };
}

/**
 * Owner decision AA for a rename from the path of a bound file that already had a missing item
 * when the rename event arrived (`absentAtRename`): that file was not there to move. The file
 * that moved is the new file the user had put there, the queued create holding the path, or one
 * the device has no record of, which is recorded as a new file where the rename put it. A file
 * recorded missing only after the event arrived did move (seed 18, `endMissingAt`). A file whose
 * delete the server holds was never there to move, whenever the answer that holds it arrived: the
 * user had deleted it before the event (FR-074, seed 1921).
 */
function movedFromMissing(
  state: DeviceState,
  store: DeviceStoreSnapshot,
  subject: Subject,
  from: VaultPath,
): Subject {
  if (subject.kind !== "file") return subject;
  if (deleteHeld(store, subject.binding)) return newFileOverMissing(store, subject, from);
  if (!missingAt(store, subject.binding, from)) return subject;
  const file = subject.binding.fileId;
  const noted = (state.work.absentAtRename ?? []).some(
    (note) => note.path === from && note.files.includes(file),
  );
  return noted ? newFileOverMissing(store, subject, from) : subject;
}

/** Whether a blocked item keeps what stands at `path` now from being recorded (`savesWithheldAt`). */
export function contentWithheldAt(state: DeviceState, path: VaultPath): boolean {
  const store = storeOf(state);
  const found = newFileOverMissing(store, subjectAt(store, path), path);
  const subject = asked(state, "contentWithheldAt", path, found, asNamed(found));
  return savesWithheldAt(store, path, subject);
}

function planContent(state: DeviceState, path: VaultPath): ContentPlan | null {
  const store = storeOf(state);
  if (exclusionsAt(store.exclusions, path).length > 0) return null;
  if (!isSyncedPath(state, path)) return null;
  // FR-125: content found by a write awaiting its conflict copy is never recorded as an edit.
  if (awaitsCopyAt(store, path)) return null;
  const subject = newFileOverMissing(store, subjectAt(store, path), path);
  if (savesWithheldAt(store, path, subject)) return null;
  switch (subject.kind) {
    case "file": {
      const { binding } = subject;
      return {
        path,
        kind: "edit",
        target: { kind: "file", file: binding.fileId },
        base: binding.base,
        derivedFromHash: heldLocalHash(store.queue, fileKey(binding.fileId), binding),
        heldHash: null,
      };
    }
    case "queued": {
      const { create } = subject;
      if (createFoundAbsent(state, create)) return newFilePlan(store, path);
      return {
        path,
        kind: "edit",
        target: { kind: "queued", operationId: create.operationId },
        base: null,
        derivedFromHash: latestLocalHash(store.queue, createKey(create.operationId), null),
        heldHash: null,
      };
    }
    case "none":
      return {
        path,
        kind: "create",
        target: { kind: "path", path },
        base: null,
        derivedFromHash: null,
        heldHash: heldAt(store.held, path)?.contentHash ?? null,
      };
    default:
      return subject satisfies never;
  }
}

/**
 * Owner decision X of 2026-11-23: content found at the path of a queued create recorded absent
 * (`QueueItem.foundAbsent`), with no vault event that brought the create's file back, is another
 * file than the create's: one the user put there while the device was down. It is recorded as its
 * own new file. The absent create is still sent and binds a missing file (decision F, FR-119).
 */
function newFilePlan(store: DeviceStoreSnapshot, path: VaultPath): ContentPlan {
  return {
    path,
    kind: "create",
    target: { kind: "path", path },
    base: null,
    derivedFromHash: null,
    heldHash: heldAt(store.held, path)?.contentHash ?? null,
  };
}

function startContent(
  state: DeviceState,
  event: Extract<PendingEvent, { kind: "create" | "modify" }>,
): DeviceState {
  const { path } = event;
  const plan = planContent(state, path);
  saveStarted(state, event, plan === null ? null : { path, today: plannedFor(plan) });
  if (plan === null) return state;
  const issued = state.shadow === undefined ? {} : { issued: state.shadow.seen.n };
  const scanned = event.scanned === true ? { scanned: true as const } : {};
  const job: RecordJob = {
    kind: "record",
    stage: "read",
    plan,
    ...markOf(event),
    ...issued,
    ...scanned,
  };
  return startJob(state, job, [{ kind: "vault-read", path }]);
}

function plannedFor(plan: ContentPlan): Named {
  const { target } = plan;
  return target.kind === "file" || target.kind === "queued" ? target : { kind: "new" };
}

/**
 * FR-136 (seed 4976): a rename event that brings a file to the path being read, arriving before the
 * read returned. The bytes may be the renamed file's, which are no content of the file the events
 * before the rename are about, so they are not recorded as its. The path is read again after the
 * waiting events, when the rename has said whose the file is. Content read for the renamed file
 * then is an edit of it, and bytes it already had are no change.
 */
export function readOvertaken(state: DeviceState, event: PendingEvent): DeviceState {
  const { job } = state;
  if (event.kind !== "rename" || job?.kind !== "record" || job.stage !== "read") return state;
  const { path } = job.plan;
  if (event.toPath !== path && !state.settings.paths.isAncestor(event.toPath, path)) return state;
  return { ...state, job: { ...job, overtaken: true } };
}

/** How many unread saves are kept: the rename that explains one comes soon after it. */
const UNREAD_SAVES_KEPT = 256;

/**
 * FR-136, FR-002: the read of a save found no file. The user may have renamed the file, or a folder
 * above it, before the read, with that event still to come. The rename takes the save along
 * (`unreadUnder`), since a rename is no save of its own and nothing else would read the file again.
 * An event the device made itself, with no mark, is no save of the user's, except one a scan made for a
 * file it listed: that is what the user had saved there while the device was down, or before it.
 */
function noteUnread(
  state: DeviceState,
  path: VaultPath,
  of: { readonly mark?: EventMark; readonly scanned?: true },
): DeviceState {
  if (of.mark === undefined && of.scanned !== true) return state;
  const others = (state.work.unreadSaves ?? []).filter((save) => save.path !== path);
  const unreadSaves = [...others, { path, ...markOf(of) }].slice(-UNREAD_SAVES_KEPT);
  return changeWork(state, { unreadSaves });
}

/**
 * The unread saves a rename from `from` took along: each is read where the rename put its file. A
 * rename that may be the echo of a move of the device's own took no save of the user's anywhere.
 */
function unreadUnder(
  state: DeviceState,
  from: VaultPath,
  to: VaultPath,
  except: readonly VaultPath[],
): PendingEvent[] {
  const { paths } = state.settings;
  const known = state.work.unreadSaves ?? [];
  if (known.length === 0 || ownMoveAlong(state, from, to) !== null) return [];
  return known
    .filter(({ path }) => path === from || paths.isAncestor(from, path))
    .map((save) => ({ path: save.path, to: renamedPath(save.path, from, to), mark: markOf(save) }))
    .filter((save) => !except.includes(save.path) && !except.includes(save.to))
    .map((save) => ({ kind: "modify", path: save.to, cameFrom: save.path, ...save.mark }));
}

/** The user deleted the file at `path`, or the device read a file there: no save there is unread. */
function saveReadAt(state: DeviceState, path: VaultPath): DeviceState {
  const known = state.work.unreadSaves ?? [];
  const left = known.filter((save) => save.path !== path);
  return left.length === known.length ? state : changeWork(state, { unreadSaves: left });
}

/** The state once the rename from `from` is recorded: the saves it took along are events again. */
function withoutUnreadUnder(state: DeviceState, from: VaultPath): DeviceState {
  const { paths } = state.settings;
  const known = state.work.unreadSaves ?? [];
  const left = known.filter(({ path }) => path !== from && !paths.isAncestor(from, path));
  return left.length === known.length ? state : changeWork(state, { unreadSaves: left });
}

/** `vault-read` returned. Nothing means the recording ends with no change. */
export function onRead(
  state: DeviceState,
  job: Extract<RecordJob, { stage: "read" }>,
  bytes: Uint8Array | null,
): DeviceState {
  const { path } = job.plan;
  saveRead(state, path, job.mark, job.issued, bytes !== null, job.overtaken === true);
  if (bytes === null) return noteUnread(endJob(state), path, job);
  const read = saveReadAt(state, path);
  if (job.overtaken === true) {
    const ended = endJob(read);
    const again: PendingEvent = { kind: "modify", path, ...markOf(job) };
    return { ...ended, events: [...ended.events, again] };
  }
  const next: RecordJob = { kind: "record", stage: "hash", plan: job.plan, bytes, ...markOf(job) };
  return startJob(read, next, [{ kind: "hash-content", bytes }]);
}

/** The sync state with its offered-copy list set to `list`; an empty list leaves the field absent. */
export function withOfferedCopies(
  sync: DeviceSyncState,
  list: readonly OfferedCopy[],
): DeviceSyncState {
  const { offeredCopies: _old, ...rest } = sync;
  return list.length === 0 ? rest : { ...rest, offeredCopies: list };
}

/** Ends every offered-copy record `ends` names, in the draft's state (FR-073). */
export function endOfferedCopies(draft: Draft, ends: (record: OfferedCopy) => boolean): void {
  const list = draft.state.offeredCopies ?? [];
  const kept = list.filter((record) => !ends(record));
  if (kept.length !== list.length) draft.setState(withOfferedCopies(draft.state, kept));
}

/** True when a live binding that holds content stands at `key` (a file to fetch, never written, holds none). */
export function holdsContentAtKey(
  bindings: readonly Binding[],
  key: Binding["canonicalKey"],
): boolean {
  return bindingsAtKey(bindings, key).some(
    (b) => isLive(b) && !(b.needsCurrent && b.lastAck === null && b.heldContentSeq === 0n),
  );
}

/**
 * FR-073: the offered-copy record of the file holding `hash` at `path`, when the copy can still be
 * adopted: no live create holds the path and the device has no binding for the copy's file.
 */
function offeredCopyAt(
  state: DeviceState,
  path: VaultPath,
  hash: ContentHash,
): OfferedCopy | undefined {
  const store = storeOf(state);
  if (liveCreateAt(store.queue, path) !== null) return undefined;
  const { paths } = state.settings;
  const key = paths.canonicalKey(path);
  const record = (store.state.offeredCopies ?? []).find(
    (r) => r.contentHash === hash && paths.canonicalKey(r.path) === key,
  );
  if (record === undefined || bindingOfFile(store.bindings, record.copy.file) !== undefined)
    return undefined;
  return record;
}

/** Binds the file holding `hash` at `path` as the record's copy, and moves it to the copy's path. */
function bindOfferedCopy(
  draft: Draft,
  state: DeviceState,
  record: OfferedCopy,
  path: VaultPath,
  hash: ContentHash,
): void {
  const acked = { revision: record.copy.revision, seq: record.copySeq };
  let bound = boundTo(draft, state, record.copy.file, path, acked, hash, "conflict-copy");
  bound = { ...bound, tombstone: false, needsCurrent: false };
  if (record.copy.path !== path) bound = followPath(draft, state, bound, record.copy.path, hash);
  draft.putHolder(bound);
  const { paths } = state.settings;
  const key = paths.canonicalKey(path);
  endOfferedCopies(draft, (r) => paths.canonicalKey(r.path) === key);
}

/**
 * Decision BN (FR-073, FR-130; seed 1964). A delete event's check finds a file at the path that is,
 * unchanged, one the reconcile offered from there and the server answered with a copy, while a
 * waiting rename has since bound another file there. The delete shows that other file is gone, and
 * the record shows the file found is the copy's: it is adopted as that copy and nothing is sent for
 * it. The other file is recorded missing (FR-119): its delete is not inferred, because a file
 * deleted and saved again may be the same file. Null when none of this holds.
 *
 * Only the delete event gives that evidence. A scan after a crash that lost it, a rename and a
 * content read of the bound file find the same bytes when the user edited the file they moved there
 * before the offer, so those record an edit of the bound file, as before.
 */
function adoptedAtDelete(
  state: DeviceState,
  job: Extract<RecordJob, { stage: "delete-check" }>,
  hash: ContentHash,
): DeviceState | null {
  if (job.own === true || underExcludedFolder(state, job.path)) return null;
  const record = offeredCopyAt(state, job.path, hash);
  if (record === undefined) return null;
  const store = storeOf(state);
  const subject = notSpared(state, store, job, deletedAt(state, store, job.path));
  if (subject.kind !== "file") return null;
  const draft = new Draft(store);
  draft.putMissing({ fileId: subject.binding.fileId, path: subject.binding.path, holdId: null });
  bindOfferedCopy(draft, state, record, job.path, hash);
  return runEffects(endDeleteCheck(state, job.path), commitEffect(draft.transaction()));
}

/**
 * FR-073: the file read at `path` is the one a cold-start offer was answered for, unchanged. It is
 * bound as the copy the answer named and moved to the copy's path, and nothing is sent. Any other
 * subject than a new file at the path, or a copy file the device has a binding for, uses nothing.
 */
function adoptOfferedCopy(
  state: DeviceState,
  plan: ContentPlan,
  hash: ContentHash,
): DeviceState | null {
  if (plan.kind !== "create" || plan.target.kind !== "path") return null;
  const record = offeredCopyAt(state, plan.path, hash);
  if (record === undefined) return null;
  const draft = new Draft(storeOf(state));
  bindOfferedCopy(draft, state, record, plan.path, hash);
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/**
 * FR-073 (seeds 2991, 4032): the file read at `path` is, unchanged, one this device's reconcile offer
 * committed there, whose binding ended unproven (`Binding.unproven`). Sent now it would be a second
 * file of content the server may hold. The first pull proves the file there (`startProof`) or ends
 * the record, and the path is then read again (`finishPage`). Other bytes are a new file's.
 */
function awaitsProof(state: DeviceState, plan: ContentPlan, hash: ContentHash): boolean {
  if (plan.kind !== "create" || plan.target.kind !== "path") return false;
  const store = storeOf(state);
  return (
    liveCreateAt(store.queue, plan.path) === null &&
    bindingsNaming(store.bindings, plan.path).some(
      (b) => !isLive(b) && b.unproven === true && b.baseHash === hash,
    )
  );
}

/**
 * Owner ruling of 2026-12-01 (user-choices seed 110): the file read at `path` is the untouched copy of a
 * file the server deleted while the rules excluded it (`KeptCopy`). It stays, is not sent, and the user
 * is told once; an edit of it, or the user's choice, sends it. A path another file needs now is no case
 * of it: what stands there is recorded, so nothing waits behind it or is written over it.
 */
function keepsDeletedCopy(
  state: DeviceState,
  plan: ContentPlan,
  hash: ContentHash,
): DeviceState | null {
  if (plan.kind !== "create" || plan.target.kind !== "path") return null;
  const store = storeOf(state);
  const copy = keptCopyAt(store, plan.path);
  if (copy === undefined || copy.contentHash !== hash) return null;
  const key = state.settings.paths.canonicalKey(plan.path);
  const wanted = (at: VaultPath): boolean => state.settings.paths.canonicalKey(at) === key;
  if (store.bindings.some((b) => isLive(b) && (b.fileId === copy.file || wanted(b.path))))
    return null;
  if (store.bindings.some((b) => b.pending !== null && wanted(b.pending.path))) return null;
  if (store.intents.some((i) => intentPaths(i).some(wanted))) return null;
  const done = endJob(state);
  if (copy.told) return done;
  const draft = new Draft(store);
  draft.putKeptCopy({ ...copy, told: true });
  return runEffects(done, [
    ...commitEffect(draft.transaction()),
    {
      kind: "notify-user",
      code: "kept-copy",
      detail: { path: copy.path, file: copy.file, reason: "deleted-on-server" },
    },
  ]);
}

/**
 * The record of a deleted file's local copy at `path`, if there is one. A record a reconcile has not
 * confirmed yet says nothing: its file may be live (`KeptCopy.unconfirmed`).
 */
export function keptCopyAt(
  store: Pick<DeviceStoreSnapshot, "state">,
  path: VaultPath,
): KeptCopy | undefined {
  return store.state.keptCopies?.find(
    (copy) => copy.path === path && copy.unconfirmed === undefined,
  );
}

/**
 * FR-074, data-model 3.6 (seeds 5413, 140): the user deleted a file and the server holds the delete. A new
 * file at its path is created (decisions BM and BO), whatever its bytes. When the server answered that
 * create `already-present`, naming the held file, it has that file there with exactly the created bytes
 * (`presentOverHold`): the item stayed, and every later look at the path created the file again, answered
 * the same way, without end. So once the server has said so, bytes read at the path that are those bytes
 * are the file returned (3.6): its missing item ends, and nothing is sent. Decided here, on the bytes just
 * read, and not at the answer: by then the user may have saved over the file or deleted it again (seed
 * 140). Null without such an answer, for other bytes, another path, or a file still to be fetched.
 */
function returnedOverHeldDelete(
  state: DeviceState,
  plan: ContentPlan,
  hash: ContentHash,
): DeviceState | null {
  if (plan.kind !== "create" || plan.target.kind !== "path") return null;
  const store = storeOf(state);
  const held = store.bindings.find(
    (b) =>
      isLive(b) &&
      b.path === plan.path &&
      !b.needsCurrent &&
      b.baseHash === hash &&
      deleteHeld(store, b) &&
      missingOf(store.missing, b.fileId)?.path === plan.path &&
      store.state.presentOverHold?.includes(b.fileId) === true,
  );
  if (held === undefined) return null;
  const draft = new Draft(store);
  draft.removeMissing(held.fileId);
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/** `hash-content` returned the hash of exactly the bytes read (FR-136). */
export function onHashed(
  state: DeviceState,
  job: Extract<RecordJob, { stage: "hash" }>,
  hash: ContentHash,
): DeviceState {
  const { plan, bytes } = job;
  if (hash === plan.derivedFromHash || hash === plan.heldHash) return endJob(state);
  const adopted = adoptOfferedCopy(state, plan, hash);
  if (adopted !== null) return adopted;
  const returned = returnedOverHeldDelete(state, plan, hash);
  if (returned !== null) return returned;
  if (awaitsProof(state, plan, hash)) return endJob(state);
  const kept = keepsDeletedCopy(state, plan, hash);
  if (kept !== null) return kept;
  const size = bytes.length;
  const next: RecordJob = { kind: "record", stage: "stage", plan, hash, size, ...markOf(job) };
  return startJob(state, next, [{ kind: "stage-content", hash, bytes }]);
}

/** The bytes are durable under their hash, so the queue item may now name them. */
export function onStaged(
  state: DeviceState,
  job: Extract<RecordJob, { stage: "stage" }>,
  env: DeviceEnv,
): DeviceState {
  const store = storeOf(state);
  const { plan, hash, size } = job;
  const draft = new Draft(store);
  draft.putItem(
    newItem(env, store, {
      kind: plan.kind,
      target: plan.target,
      base: plan.base,
      contentHash: hash,
      contentSize: toByteSize(size),
      derivedFromHash: plan.derivedFromHash,
      derivedFromPath: null,
    }),
  );
  // FR-074: a held file whose content changed becomes a new local file.
  if (plan.heldHash !== null) draft.removeHeld(plan.path);
  // FR-073: a recording at the path ends the offered-copy records there; the bytes are not the copy's.
  const key = state.settings.paths.canonicalKey(plan.path);
  endOfferedCopies(draft, (r) => state.settings.paths.canonicalKey(r.path) === key);
  draft.endKeptCopies((copy) => state.settings.paths.canonicalKey(copy.path) === key);
  // The content just read at the path is recorded as this file's edit, so the local file there is
  // this file's from now on, also once the edit is acknowledged and no longer queued (`putHolder`).
  if (plan.target.kind === "file") {
    const edited = draft.binding(plan.target.file);
    if (edited !== null && isLive(edited) && edited.path === plan.path) draft.putHolder(edited);
  }
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

// Deletes.

function startDelete(
  state: DeviceState,
  path: VaultPath,
  spares?: readonly FileId[],
  own?: true,
  mark?: EventMark,
  madeInside?: true,
): DeviceState {
  const store = storeOf(state);
  if (openIntentAt(store, path) !== null) {
    // FR-130, FR-144: decided once the step touching this path has settled.
    return keepMark(keepDelete(state, path, own === true, spares), path, mark, own === true);
  }
  const job: RecordJob = {
    kind: "record",
    stage: "delete-check",
    path,
    ...(mark === undefined ? {} : { mark }),
    ...(spares === undefined ? {} : { spares }),
    ...(own === undefined ? {} : { own }),
    ...(madeInside === undefined ? {} : { madeInside }),
  };
  return startJob(state, job, [{ kind: "vault-hash", path }]);
}

/**
 * Keeps a delete event at `path` until the step touching the path has settled (`releaseKept`). One
 * event is kept a path. The echo of the device's own removal (`own`) is kept as such only while no
 * delete of the user's is kept there: the user's delete is the one that is decided (FR-144).
 *
 * FR-045, INV-3 (delete audit, case R7): a delete of the user's marked as not the delete of certain
 * files (`PendingEvent.spares`) is kept with that mark (`DeviceState.keptSpares`), as `own` is. The
 * one kept event stands for every delete of the user's kept at the path, so it spares only the
 * files each of them spares: a delete with no mark kept there ends the mark.
 */
function keepDelete(
  state: DeviceState,
  path: VaultPath,
  own: boolean,
  spares: readonly FileId[] = [],
): DeviceState {
  const keptOwn = state.keptOwn ?? [];
  if (!state.kept.includes(path)) {
    const kept = [...state.kept, path];
    if (own) return { ...state, kept, keptOwn: [...keptOwn, path] };
    return withKeptSpares({ ...state, kept }, path, spares);
  }
  if (own) return state;
  if (!keptOwn.includes(path)) {
    const both = keptSparesAt(state, path).filter((file) => spares.includes(file));
    return withKeptSpares(state, path, both);
  }
  return withKeptSpares({ ...state, keptOwn: keptOwn.filter((p) => p !== path) }, path, spares);
}

/**
 * The marks of the delete events kept at a path: each of the user's, in order, since each names its
 * own file, or the echo's while none of the user's is kept there (`keepDelete`).
 */
function keepMark(
  state: DeviceState,
  path: VaultPath,
  mark: EventMark | undefined,
  own: boolean,
): DeviceState {
  if (mark === undefined) return state;
  const marks = state.keptMarks ?? [];
  const others = marks.filter((k) => k.path !== path || k.mark.stamp.kind !== "own");
  if (own && marks.some((k) => k.path === path)) return state;
  return { ...state, keptMarks: [...(own ? marks : others), { path, mark }] };
}

/** The files the delete event kept at `path` is marked as sparing, or none. */
function keptSparesAt(state: DeviceState, path: VaultPath): readonly FileId[] {
  return (state.keptSpares ?? []).find((k) => k.path === path)?.files ?? [];
}

/**
 * FR-144, FR-045: the device has just put `file` at `path`, a path its step found empty. A delete
 * of the user's kept for that path was received before the step ran, so it removed an earlier file
 * and is never the delete of `file`: it is marked as sparing it, as a delete still waiting in the
 * list is. The echo of the device's own removal names no file and takes no mark.
 */
export function spareKeptAt(state: DeviceState, path: VaultPath, file: FileId): DeviceState {
  if (!state.kept.includes(path) || (state.keptOwn ?? []).includes(path)) return state;
  const spared = keptSparesAt(state, path);
  return spared.includes(file) ? state : withKeptSpares(state, path, [...spared, file]);
}

/** The state with the delete kept at `path` marked as sparing exactly `files`. */
function withKeptSpares(
  state: DeviceState,
  path: VaultPath,
  files: readonly FileId[],
): DeviceState {
  const marked = state.keptSpares ?? [];
  const others = marked.filter((k) => k.path !== path);
  if (files.length === 0) {
    return others.length === marked.length ? state : { ...state, keptSpares: others };
  }
  return { ...state, keptSpares: [...others, { path, files }] };
}

/** The queued delete for a file, or null when its newest operation is already a delete. */
export function queueDelete(
  draft: Draft,
  env: DeviceEnv,
  subject: Exclude<Subject, { kind: "none" }>,
  movedOutOfSyncedSet: boolean,
): QueueItem | null {
  const queue = draft.queue();
  const store = { ...draft.base, queue };
  if (subject.kind === "file") {
    const { binding } = subject;
    const key = fileKey(binding.fileId);
    if (lastItemOn(queue, key)?.kind === "delete") return null;
    leaveIntents(draft, binding.fileId);
    draft.removeMissing(binding.fileId);
    const item = newItem(env, store, {
      kind: "delete",
      target: { kind: "file", file: binding.fileId },
      base: binding.base,
      derivedFromHash: latestLocalHash(queue, key, binding),
      derivedFromPath: null,
      movedOutOfSyncedSet,
    });
    draft.putItem(item);
    return item;
  }
  const key = createKey(subject.create.operationId);
  if (lastItemOn(queue, key)?.kind === "delete") return null;
  // FR-143: the delete refers to the queued create, which is still sent.
  const item = newItem(env, store, {
    kind: "delete",
    target: { kind: "queued", operationId: subject.create.operationId },
    base: null,
    derivedFromHash: latestLocalHash(queue, key, null),
    derivedFromPath: null,
    movedOutOfSyncedSet,
  });
  draft.putItem(item);
  return item;
}

/** The file had a missing item when a delete event now waiting at `path` arrived (FR-119). */
function absentAtDelete(state: DeviceState, path: VaultPath, file: FileId): boolean {
  const noted = state.work.absentAtDelete ?? [];
  return noted.some((note) => note.path === path && note.files.includes(file));
}

/**
 * FR-045, FR-119 (seed 2339): the file the device held over a queued create found absent at `path`
 * (`heldOverAbsentCreate`), when a scan that ran while the delete event waited has recorded it
 * missing there. The item is younger than the event (`absentAtDelete` does not note the file), so
 * the event is the user's delete of that file, as when no create is queued there (seed 370). Null
 * otherwise, and when the missing item is for a held delete (FR-074).
 */
function deletedOverAbsentCreate(
  state: DeviceState,
  store: DeviceStoreSnapshot,
  path: VaultPath,
): Subject | null {
  const create = liveCreateAt(store.queue, path);
  if (create === null || !createFoundAbsent(state, create)) return null;
  const missing = store.missing.filter((m) => m.holdId !== null || m.path !== path);
  const held = heldOverAbsentCreate({ ...store, missing }, path);
  if (held === null || absentAtDelete(state, path, held.fileId)) return null;
  return { kind: "file", binding: held };
}

/**
 * The file a delete event at `path` removed: `subjectAt`, unless that is a bound file that
 * already had a missing item when the event arrived (FR-119, `absentAtDelete`). The file that left
 * the path was then never that file: it was a file the user saved there and deleted before the device
 * recorded it (seeds 400 and 182), or another server file the device wrote there and removed again
 * when its delete arrived (seed 690). A missing file is deleted only by the user's explicit choice
 * (FR-045, owner decision F), so the event deletes a queued create whose file was there, or nothing.
 * An event that arrived before the file was found missing is still that file's delete (seed 370).
 * A file whose delete the server holds is deleted already, so no event is its delete (FR-074).
 */
function deletedAt(state: DeviceState, store: DeviceStoreSnapshot, path: VaultPath): Subject {
  const subject = deletedOverAbsentCreate(state, store, path) ?? subjectAt(store, path);
  if (subject.kind !== "file") return subject;
  if (deleteHeld(store, subject.binding)) return newFileOverMissing(store, subject, path);
  if (!absentAtDelete(state, path, subject.binding.fileId)) return subject;
  if (!hasMissingItem(store.missing, subject.binding.fileId)) return subject;
  const create = liveCreateAt(store.queue, path);
  return create === null ? { kind: "none" } : { kind: "queued", create };
}

/**
 * FR-045, FR-136 (seed 630): the device put the files in `spares` at `path` after the delete event
 * had reached the core, having seen the path as the event left it. The event removed an earlier
 * file, so it is never the delete of one of them, though the check finds the path empty because
 * the user has since renamed that file away. It deletes another file the device holds bound at the
 * path, such as one a rename waiting ahead of it brought there, or nothing. A file that already had
 * a missing item when the event arrived, or whose delete the server holds, is not one (FR-119,
 * FR-074, as in `deletedAt`; seed 4719).
 */
function notSpared(
  state: DeviceState,
  store: DeviceStoreSnapshot,
  job: { readonly path: VaultPath; readonly spares?: readonly FileId[] },
  subject: Subject,
): Subject {
  const { path, spares } = job;
  if (spares === undefined || subject.kind !== "file") return subject;
  if (!spares.includes(subject.binding.fileId)) return subject;
  const other = bindingsNaming(store.bindings, path).find(
    (b) =>
      isLive(b) &&
      !spares.includes(b.fileId) &&
      !neverHeld(b) &&
      !deleteHeld(store, b) &&
      !(absentAtDelete(state, path, b.fileId) && hasMissingItem(store.missing, b.fileId)) &&
      lastItemOn(store.queue, fileKey(b.fileId))?.kind !== "delete",
  );
  return other === undefined ? { kind: "none" } : { kind: "file", binding: other };
}

/**
 * FR-045, FR-136 (seed 599): a delete event marked with `spares` whose check finds exactly the
 * bytes of a spared file the device holds bound at the path, so the device wrote them there after
 * the event arrived. The user's delete removed another file they had put at the path, which the
 * waiting events since moved or saved there, and the written file is not that file's. Returns the
 * spared file's binding, or null when the bytes found are not its content.
 */
function sparedBytesAt(
  store: DeviceStoreSnapshot,
  job: Extract<RecordJob, { stage: "delete-check" }>,
  hash: ContentHash,
): Binding | null {
  return (
    bindingsNaming(store.bindings, job.path).find(
      (b) =>
        isLive(b) &&
        b.pending === null &&
        b.baseHash === hash &&
        job.spares?.includes(b.fileId) === true,
    ) ?? null
  );
}

/**
 * A spared file whose local file the user's waiting move onto its path had taken (`replaceFilesAt`,
 * owner decision Q) holds its content again once that move's file is deleted: its bytes are the
 * ones at the path, so the echo of the device's own write is its content and an edit of no other
 * file (`heldLocalHash`).
 */
function heldAgain(draft: Draft, binding: Binding): void {
  if (!neverHeld(binding)) return;
  draft.putHolder({ ...binding, needsCurrent: false, heldContentSeq: binding.appliedSeq });
}

/** The delete check of one event at `path` has ended: its note, if any, is used up. */
function endDeleteCheck(state: DeviceState, path: VaultPath): DeviceState {
  const noted = state.work.absentAtDelete ?? [];
  const at = noted.findIndex((note) => note.path === path);
  if (at < 0) return endJob(state);
  return changeWork(endJob(state), { absentAtDelete: noted.filter((_, i) => i !== at) });
}

/**
 * FR-045 (owner decisions M and AC, 2026-11-23): a delete event at a path under a folder the
 * device's selective-sync rules now exclude records nothing. A change of the rules never creates a
 * delete, and exclusion wins: what the user does to local files in an excluded folder is not
 * synced. A queued create recorded there before the rules changed is still sent, and the file it
 * binds is a missing item (FR-119, `deletedUnderExclusion`). A path outside the synced set for
 * another reason than the rules is not covered.
 */
function underExcludedFolder(state: DeviceState, path: VaultPath): boolean {
  const rules = state.capabilities.rules;
  return rules !== null && !state.settings.capabilities.inSelectiveSync(rules, path);
}

/**
 * The delete check of an event under an excluded folder found no file (`underExcludedFolder`). No
 * delete is recorded, and the file that was there left it under the exclusion.
 */
function deletedUnderExclusion(state: DeviceState, path: VaultPath, says: DeleteSays): DeviceState {
  const store = storeOf(state);
  const subject = says.kind === "rows" ? deletedAt(state, store, path) : subjectGone(store, says);
  const ended = endDeleteCheck(state, path);
  const draft = new Draft(store);
  leftUnderExclusion(draft, state, subject);
  endCopiesUnder(draft, state, path);
  return draft.isEmpty() ? ended : runEffects(ended, commitEffect(draft.transaction()));
}

/**
 * The file `subject` left its path under an excluded folder: the user deleted it there (FR-045,
 * owner decisions M and AC), or renamed it there to another path outside the synced set (owner
 * decision BE). Both are one rule, and nothing is queued.
 *
 * A bound file leaves the synced set on this device, as when a pulled move takes a file into an
 * excluded folder (decisions H and I): the server file stays, and it is fetched again when the
 * rules include the path. A file found at the path then, or at the path a rename gave it, is the
 * user's own new file, never this file's content. A file with anything queued, or one an intent is
 * still moving, stays bound (FR-042). One with queued work is recorded missing, so its queued
 * operations are still sent and a file the user then puts at the path is never an edit of this
 * binding (FR-119, decisions AA and AC, seeds 263, 511, 759, 448); one
 * an intent is moving is left as it is. A queued create is
 * recorded absent (`QueueItem.foundAbsent`, owner decision X): it is still sent, and the file it
 * binds is a missing item.
 */
function leftUnderExclusion(draft: Draft, state: DeviceState, subject: Subject): void {
  if (subject.kind === "none") return;
  if (subject.kind === "queued") {
    if (createFoundAbsent(state, subject.create)) return;
    draft.putItem({ ...subject.create, foundAbsent: true });
    return;
  }
  const { binding } = subject;
  if (binding.pending !== null) return;
  if (itemsOnKey(draft.queue(), fileKey(binding.fileId)).length > 0) {
    keepMissing(draft, binding);
    return;
  }
  leaveIntents(draft, binding.fileId);
  endSyncingUnderExclusion({ queue: draft.queue() }, draft, binding);
}

/**
 * FR-130, owner decision AI of 2026-11-24: a user's rename waiting behind a delete event puts
 * another file at the delete's path: a rename whose target is the path, or a rename of a folder
 * that brings a file the device holds to the path. The file the delete's check then finds is the
 * one that rename brought, so the delete is a real delete of what was there before.
 *
 * Only a user's rename counts. A rename event that may be the echo of a move this device applied
 * itself (`ownMoveAlong`: a remembered own move or a done step of an open intent from that source
 * to that target) proves nothing about the user. A create the device made of a user's rename when a
 * write of its own emptied the rename's source (`PendingEvent.renamedFrom`) counts as that rename.
 * A create or modify event at the path that never was a rename is no such event: a file deleted
 * and saved again at its path is the same file saved again, the way
 * editors save (FR-130, owner decision of 2026-11-22).
 */
function userRenameOnto(state: DeviceState, path: VaultPath): boolean {
  const { paths } = state.settings;
  const store = storeOf(state);
  return state.events.some((event) => {
    // A rename the device turned into a create at its target (`forgetEventsAt`) is still one.
    if (event.kind === "create" && event.renamedFrom !== undefined) {
      return event.path === path && ownMoveAlong(state, event.renamedFrom, event.path) === null;
    }
    if (event.kind !== "rename") return false;
    if (ownMoveAlong(state, event.path, event.toPath) !== null) return false;
    if (event.toPath === path) return true;
    if (!paths.isAncestor(event.toPath, path)) return false;
    const source = `${event.path}${path.slice(event.toPath.length)}` as VaultPath;
    if ((event.except ?? []).includes(source)) return false;
    return subjectAt(store, source).kind !== "none";
  });
}

/**
 * FR-130, FR-045 (seeds 62, 101): a delete event's path whose folder a waiting rename then moves
 * away, with a file arriving at the path only after that rename. The check reads the path now and
 * finds that new file, but no event at the path stands between the delete and the rename, so the
 * path was empty when the folder moved: the file the delete was about is gone, and what is there
 * came later. The delete is a real delete of what was there before, and the folder move never
 * carries that file. Any create, modify or rename onto the path ahead of the rename, or another
 * delete there, leaves the check as it is: that save is the same file saved again.
 */
function refilledAfterMoveAway(state: DeviceState, path: VaultPath): boolean {
  const { paths } = state.settings;
  const holds = (folder: VaultPath): boolean => folder === path || paths.isAncestor(folder, path);
  const events = state.events;
  for (let index = 0; index < events.length; index++) {
    const event = events[index] as PendingEvent;
    if (event.kind === "rename" && holds(event.path)) {
      if ((event.except ?? []).includes(path)) return false;
      if (ownMoveAlong(state, event.path, event.toPath) !== null) return false;
      return events.slice(index + 1).some((later) => arrivesAt(later, holds, path));
    }
    if (event.kind === "delete" && event.path === path) return false;
    if (event.kind === "rename" && arrivesAt(event, holds, path)) return false;
  }
  return false;
}

/** An event that puts a file at `path`: a save there or a rename onto it or onto a folder above it. */
function arrivesAt(
  event: PendingEvent,
  holds: (folder: VaultPath) => boolean,
  path: VaultPath,
): boolean {
  if (event.kind === "create" || event.kind === "modify") return event.path === path;
  return event.kind === "rename" && holds(event.toPath);
}

/**
 * What the file a delete event's stamp names is to the device. One the device records as deleted or
 * moved out of the synced set already (FR-045) is none of its files any more, wherever it was since.
 */
function subjectGone(store: DeviceStoreSnapshot, says: DeleteSays): Subject {
  if (says.kind !== "gone") return { kind: "none" };
  const { file } = says;
  if (file.kind === "file") {
    const binding = bindingOfFile(store.bindings, file.file);
    return binding === undefined || !isLive(binding) || deleteQueued(store, binding)
      ? { kind: "none" }
      : { kind: "file", binding };
  }
  if (file.kind === "new") return { kind: "none" };
  const create = queuedItem(store.queue, file.operationId);
  // A refused create has no server file, so nothing of it is the user's to delete there.
  if (create === undefined || create.status === "blocked") return { kind: "none" };
  const last = lastItemOn(store.queue, createKey(create.operationId));
  return last?.kind === "delete" ? { kind: "none" } : { kind: "queued", create };
}

/**
 * A delete event whose stamp names no file, with nothing at its path: no delete is inferred, and a
 * file the device has there which the map knows nowhere is found gone (FR-119).
 */
function foundGone(state: DeviceState, draft: Draft, path: VaultPath): void {
  const subject = subjectAt(storeOf(state), path);
  if (subject.kind === "file") {
    const { binding } = subject;
    if (binding.pending === null && standsNowhere(state, binding.local)) {
      keepMissing(draft, binding);
    }
  } else if (subject.kind === "queued") {
    const { create } = subject;
    if (create.foundAbsent !== true && standsNowhere(state, create.local)) {
      draft.putItem({ ...create, foundAbsent: true });
    }
  }
}

/**
 * `vault-hash` returned for a delete event's path (FR-045, FR-130).
 *
 * The event is the delete of the file its stamp names (data-model 3.11), and of no other: what is
 * bound at the path now never says whose delete it is. The disk keeps its veto: a file that stands,
 * or was saved again and stands at the path, is not deleted (decision BH). A stamp that names no
 * file, or one the rows do not know, deletes nothing. Where the map does not say
 * (`DeleteSays`, `rows`), the event is decided by the rows and by what the device wrote meanwhile.
 */
export function onDeleteChecked(
  state: DeviceState,
  job: Extract<RecordJob, { stage: "delete-check" }>,
  hash: ContentHash | null,
  env: DeviceEnv,
): DeviceState {
  // The echo of the device's own removal names no file: the user deleted nothing (INV-3).
  const stamped: DeleteSays =
    job.own === true
      ? { kind: "own" }
      : deleteSays(
          state,
          job.path,
          job.mark,
          hash,
          (from, to) => ownMoveAlong(state, from, to) !== null,
        );
  // The device put the named file at the path after the event (`PendingEvent.spares`): the map and
  // what the device recorded do not agree, so the rows decide.
  const spared =
    stamped.kind === "gone" &&
    stamped.file.kind === "file" &&
    job.spares?.includes(stamped.file.file) === true;
  const says: DeleteSays =
    stamped.kind === "gone" && spared
      ? { kind: "rows", real: stamped.seen, not: stamped.seen }
      : stamped;
  const next = decideDelete(state, job, hash, says, env);
  deleteDecided(state, next, job.path, job.mark, hash, says);
  return next;
}

function decideDelete(
  state: DeviceState,
  job: Extract<RecordJob, { stage: "delete-check" }>,
  hash: ContentHash | null,
  says: DeleteSays,
  env: DeviceEnv,
): DeviceState {
  // By the rows, a file present at the path means the event creates nothing, unless a user's rename
  // waiting behind this event brought that file there: then the delete was of what was there before
  // it (FR-130, owner decision AI of 2026-11-24).
  const renamed =
    hash !== null && (userRenameOnto(state, job.path) || refilledAfterMoveAway(state, job.path));
  const spared = hash === null || renamed ? null : sparedBytesAt(storeOf(state), job, hash);
  const present = hash !== null && !renamed && spared === null;
  const own = says.kind === "own";
  const adopted = present ? adoptedAtDelete(state, job, hash) : null;
  if (adopted !== null) return afterDelete(adopted, says, false);
  const stands = says.kind === "gone" ? false : says.kind === "stands" || present;
  if (stands) return afterDelete(endDeleteCheck(state, job.path), says, false);
  if (!own) {
    // Decision BP: the event is decided again once the wait of a never-held file's write has ended.
    const { path, spares } = job;
    const again: PendingEvent = {
      kind: "delete",
      path,
      ...(spares === undefined ? {} : { spares }),
      ...(job.madeInside === undefined ? {} : { madeInside: job.madeInside }),
      ...markOf(job),
    };
    const released = releaseTornFirstWrites(endJob(state), again);
    if (released !== null) return released;
  }
  const decided = afterDelete(state, says, true);
  // A delete made while the path was synced is one, whatever the rules are by now (`madeInside`).
  if (underExcludedFolder(state, job.path) && job.madeInside !== true) {
    return own ? endDeleteCheck(decided, job.path) : deletedUnderExclusion(decided, job.path, says);
  }
  return deleteGone(decided, job, says, spared, hash === null, env);
}

/**
 * FR-045 (seeds 370, 3320): the file a delete event's stamp names, when it is bound at the path and
 * was found missing there only after the event arrived (`absentAtDelete`): the event is its delete
 * when the rows name none, as when another missing file bound there hides it. Null otherwise.
 */
function foundMissingSince(
  state: DeviceState,
  job: Extract<RecordJob, { stage: "delete-check" }>,
): Subject | null {
  const { path } = job;
  const store = storeOf(state);
  const local = stampedLocal(state, job.mark);
  if (local === null) return null;
  const binding = bindingsNaming(store.bindings, path).find((b) => isLive(b) && b.local === local);
  if (binding === undefined || !missingAt(store, binding, path)) return null;
  if (absentAtDelete(state, path, binding.fileId) || deleteQueued(store, binding)) return null;
  return job.spares?.includes(binding.fileId) === true ? null : { kind: "file", binding };
}

/** The file a checked delete event is about is gone: its delete is recorded (`onDeleteChecked`). */
function deleteGone(
  state: DeviceState,
  job: Extract<RecordJob, { stage: "delete-check" }>,
  says: DeleteSays,
  spared: Binding | null,
  empty: boolean,
  env: DeviceEnv,
): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  const byRows = notSpared(state, store, job, deletedAt(state, store, job.path));
  const since = byRows.kind === "none" && empty ? foundMissingSince(state, job) : null;
  const subject: Subject = says.kind === "rows" ? (since ?? byRows) : subjectGone(store, says);
  // The file the device wrote is the only file found: no other file of the user's was there.
  if (spared !== null && subject.kind === "none") return endDeleteCheck(state, job.path);
  if (spared !== null) heldAgain(draft, spared);
  if (subject.kind === "queued" && createFoundAbsent(state, subject.create)) {
    // The create's file was already gone: this delete is of a file the device wrote there from
    // the server (seed 83), whose own entry ends it. Nothing is the user's to delete (FR-045).
    return endDeleteCheck(state, job.path);
  }
  if (subject.kind !== "none") {
    queueDelete(draft, env, subject, false);
  } else if (says.kind === "unknown" && empty) {
    foundGone(state, draft, job.path);
  } else {
    const refused = blockedCreateAt(store.queue, store.blocked, job.path);
    if (refused !== null) clearRefusedCreate(draft, refused);
  }
  return runEffects(endDeleteCheck(state, job.path), commitEffect(draft.transaction()));
}

// Renames.

function renamedPath(path: VaultPath, from: VaultPath, to: VaultPath): VaultPath {
  return `${to}${path.slice(from.length)}` as VaultPath;
}

interface MovedFile {
  readonly ref: QueueFileRef;
  readonly binding: Binding | null;
  readonly fromPath: VaultPath;
  readonly toPath: VaultPath;
}

/**
 * A binding with no local file at its path: a file the device was told about and never wrote, or
 * one whose write a local obstacle blocked (FR-049).
 */
function notHeldLocally(store: DeviceStoreSnapshot, binding: Binding): boolean {
  if (neverHeld(binding)) return true;
  return blockedOf(store.blocked, binding.fileId).some(
    (b) => b.reason === "local-obstacle" && b.targetPath === null && b.path === binding.path,
  );
}

function filesUnder(
  state: DeviceState,
  from: VaultPath,
  to: VaultPath,
  except: readonly VaultPath[] = [],
  wrote: readonly FileId[] = [],
): MovedFile[] {
  const store = storeOf(state);
  const { paths } = state.settings;
  const out: MovedFile[] = [];
  const absentBefore = new Set(
    (state.work.absentAtRename ?? []).filter((n) => n.path === from).flatMap((n) => n.files),
  );
  for (const binding of store.bindings) {
    if (!isLive(binding) || !paths.isAncestor(from, binding.path)) continue;
    // A file written at that path after the folder moved did not move with it (`forgetLeftFile`).
    if (except.includes(binding.path)) continue;
    // A file the device itself put under the folder after the rename event had reached the core
    // was not in the folder the user moved (`PendingEvent.wrote`, seed 951).
    if (wrote.includes(binding.fileId)) continue;
    if (lastItemOn(store.queue, fileKey(binding.fileId))?.kind === "delete") continue;
    // A file the device holds no local file for did not move with the folder: the user moved only
    // what was there (FR-044, FR-049). A file already missing when the rename event arrived was
    // not there either (FR-119, seeds 902, 388); one found missing since moved with the folder.
    if (notHeldLocally(store, binding)) continue;
    // Nor was a file whose delete the server holds, which the user deleted earlier (FR-074).
    if (deleteHeld(store, binding)) continue;
    if (absentBefore.has(binding.fileId) && hasMissingItem(store.missing, binding.fileId)) continue;
    out.push({
      ref: { kind: "file", file: binding.fileId },
      binding,
      fromPath: binding.path,
      toPath: renamedPath(binding.path, from, to),
    });
  }
  for (const item of store.queue) {
    if (item.kind !== "create" || item.status === "blocked") continue;
    // A queued create whose file the user deleted since did not move with the folder, as for a
    // binding above (seed 40: a file deleted and saved again at one path is two queued creates).
    if (lastItemOn(store.queue, createKey(item.operationId))?.kind === "delete") continue;
    const local = localPathOfCreate(store.queue, item);
    if (local === null || !paths.isAncestor(from, local)) continue;
    // A queued create whose file the startup scan found absent was not in the folder when the
    // user moved it: the user moved only what was there (FR-045, FR-119, seed 351).
    if (createFoundAbsent(state, item)) continue;
    out.push({
      ref: { kind: "queued", operationId: item.operationId },
      binding: null,
      fromPath: local,
      toPath: renamedPath(local, from, to),
    });
  }
  return out;
}

/**
 * A user's move of a file out of the synced set (FR-045): a delete marked "moved out of the synced
 * set", and the local file stays where the user put it. The device records an `excluded` exclusion
 * for the file at its new path, because it now holds the file there and should not sync it
 * (data-model, LocalExclusion). The acknowledgement of that delete keeps the exclusion.
 */
function leaveSyncedSet(
  draft: Draft,
  env: DeviceEnv,
  subject: Exclude<Subject, { kind: "none" }>,
  to: VaultPath,
): void {
  const item = queueDelete(draft, env, subject, true);
  if (item === null || subject.kind !== "file") return;
  draft.putExclusion({ fileId: subject.binding.fileId, path: to, kind: "excluded" });
}

/**
 * A rename of a file the device keeps out of sync because the user moved it out of the synced set
 * (data-model LocalExclusion, "Conditions change"). Moved to another path outside the set, the
 * exclusion follows it. Moved back into the set, the exclusion goes and the file is recorded as a
 * new file by the event the rename leaves, since the server deleted the file it was (FR-045).
 */
function releaseExclusionsUnder(
  draft: Draft,
  state: DeviceState,
  from: VaultPath,
  to: VaultPath,
): Set<FileId> {
  const { paths } = state.settings;
  const toFetch = new Set<FileId>();
  endCopiesUnder(draft, state, from);
  for (const exclusion of draft.exclusions()) {
    if (exclusion.kind !== "excluded") continue;
    // Owner decision I: a record of a server file the device was told about is not the user's
    // move out, and the user's rename moves no file of it; it stays until the rules release it.
    if (exclusion.pulled !== undefined) continue;
    if (exclusion.path !== from && !paths.isAncestor(from, exclusion.path)) continue;
    const moved = renamedPath(exclusion.path, from, to);
    if (isSyncedPath(state, moved)) {
      draft.removeExclusion(exclusion.fileId);
      // FR-049, rule 5: the record stood for a revision of a held file that the device did not
      // fetch while its path was excluded. The file is synced again, so the server's current
      // revision is fetched now; without it the device would keep the content it held before
      // (seed 5499).
      const held = draft.binding(exclusion.fileId);
      if (held !== null && isLive(held)) {
        toFetch.add(held.fileId);
        if (!held.needsCurrent) draft.putBinding({ ...held, needsCurrent: true });
      }
    } else draft.putExclusion({ ...exclusion, path: moved });
  }
  return toFetch;
}

/**
 * The `excluded` exclusions whose paths the current rules no longer exclude (data-model
 * LocalExclusion, "Conditions change", FR-045). Each goes. A file the user moved out is recorded
 * as a new file found there: the server deleted the file it was when it left the synced set. A
 * server file a pulled entry told the device about is bound as not held, so its current revision
 * is fetched (owner decision I, `releaseExclusion`); a local file the user saved there meanwhile
 * is recorded as the user's own new file and never overwritten. Run whenever the device is idle,
 * so it covers the rules read at startup and every read after `selective-sync-changed`.
 */
export function releaseExclusions(state: DeviceState): DeviceState {
  if (state.store === null || state.capabilities.rules === null || state.capabilities.stale) {
    return state;
  }
  if (state.store.exclusions.length === 0) return state;
  const back = state.store.exclusions.filter(
    (e) => e.kind === "excluded" && isSyncedPath(state, e.path) && !excludedAhead(state, e.path),
  );
  if (back.length === 0) return state;
  const draft = new Draft(state.store);
  for (const exclusion of back) releaseExclusion(draft, state, exclusion);
  const events: PendingEvent[] = back.map((e) => ({ kind: "create", path: e.path }));
  return runEffects(prependEvents(state, events), commitEffect(draft.transaction()));
}

function sameRef(a: QueueFileRef, b: QueueFileRef): boolean {
  return a.kind === "file"
    ? b.kind === "file" && a.file === b.file
    : b.kind === "queued" && a.operationId === b.operationId;
}

function sameSubject(a: Subject, b: Subject): boolean {
  if (a.kind === "file" && b.kind === "file") return a.binding.fileId === b.binding.fileId;
  if (a.kind === "queued" && b.kind === "queued") {
    return a.create.operationId === b.create.operationId;
  }
  return false;
}

// The device's own moves (FR-130).

/** Moves kept for matching. An echo older than this many later moves is no longer expected. */
const OWN_MOVES_KEPT = 256;

/** The direct moves an intent step applies: a rename inside the vault, which may echo late. */
function movesOf(store: DeviceStoreSnapshot, intent: VaultIntent): OwnMove[] {
  if (intent.steps !== null) {
    const step = intent.steps[intent.nextStep];
    if (step === undefined || step.state !== "pending" || step.temporaryPath !== null) return [];
    return [{ fileId: step.fileId, fromPath: step.fromPath, toPath: step.toPath }];
  }
  if (intent.toPath === null || intent.toPath === intent.path) return [];
  if (intent.action !== "move" && intent.action !== "write") return [];
  const binding = bindingForIntent(store, intent);
  if (binding === null) return [];
  return [{ fileId: binding.fileId, fromPath: intent.path, toPath: intent.toPath }];
}

/**
 * A `vault-apply` result returned. A move the vault applied is remembered, so its rename echo can be
 * told from a user's rename when it arrives after a later step filled its source again (FR-130).
 * It runs before the intent job sees the result, while the intent still names the step it applied.
 */
export function noteOwnMove(state: DeviceState, result: unknown): DeviceState {
  const job = state.job;
  if (job === null || job.kind !== "intent" || state.store === null) return state;
  const kind = (result as { kind?: unknown } | null)?.kind;
  if (kind !== "applied" && kind !== "already-applied") return state;
  const intent = state.store.intents.find((i) => i.intentId === job.intentId);
  if (intent === undefined) return state;
  const moves = movesOf(state.store, intent);
  if (moves.length === 0) return state;
  return { ...state, ownMoves: [...state.ownMoves, ...moves].slice(-OWN_MOVES_KEPT) };
}

/**
 * A move this device applied that a rename event from `from` to `to` may be the echo of: the
 * device's own step from `from` to `to`, remembered since it was applied or still recorded in an
 * open intent, for the file the device now holds at `to`.
 */
function ownMoveFor(
  state: DeviceState,
  from: VaultPath,
  to: VaultPath,
  atTarget: Subject,
): OwnMove | null {
  if (atTarget.kind !== "file") return null;
  const file = atTarget.binding.fileId;
  const matches = (m: OwnMove): boolean =>
    m.fileId === file && m.fromPath === from && m.toPath === to;
  const remembered = state.ownMoves.find(matches);
  if (remembered !== undefined) return remembered;
  for (const intent of storeOf(state).intents) {
    for (const step of intent.steps ?? []) {
      if (step.temporaryPath !== null || step.state !== "done") continue;
      const move = { fileId: step.fileId, fromPath: step.fromPath, toPath: step.toPath };
      if (matches(move)) return move;
    }
  }
  return null;
}

function forgetOwnMove(state: DeviceState, move: OwnMove): DeviceState {
  const index = state.ownMoves.findIndex(
    (m) => m.fileId === move.fileId && m.fromPath === move.fromPath && m.toPath === move.toPath,
  );
  if (index < 0) return state;
  return { ...state, ownMoves: state.ownMoves.filter((_, i) => i !== index) };
}

/**
 * FR-130: the adapter lets a rename echo of the device's own move through only when a later step of
 * the device's own, in a folder-move swap or chain or a later entry of the same page, filled the
 * source again before the echo arrived. The device then already holds another file at the target.
 * Such an event is dropped as an echo only when the device can prove it is its own: it matches a
 * move the device applied from that source to that target, for the file the device holds at the
 * target, and the source is not empty (a user's rename empties it; the echo got through only
 * because a step of the device's refilled it), or, while the device still holds the moved file at
 * the target, is empty only because an event of the user's that arrived after it took the file
 * there away (`emptiedSince`). Content is not compared: a save the user makes at either path while
 * the echo waits must not turn the echo into a move. Anything else is the user's rename and is
 * recorded, even onto a path the device still has bound to another file whose local file went
 * with no event: the server then decides it (FR-032), and no content is ever recorded under the
 * file whose local file went (FR-002).
 */
function needsEchoCheck(state: DeviceState, subject: Subject, from: VaultPath, to: VaultPath) {
  if (subject.kind === "none") return null;
  const atTarget = subjectSeen(state, "needsEchoCheck", to);
  if (atTarget.kind === "none") return ownMoveAlong(state, from, to);
  if (sameSubject(subject, atTarget)) return null;
  return ownMoveFor(state, from, to, atTarget);
}

/**
 * FR-130, FR-144: a move this device applied from `from` to `to` when the device holds no file at
 * the target any more, as when the user deleted the file the step moved there before the step's
 * late echo arrived. An echo of the device's own completed step never becomes a user move,
 * whatever happened to the target since: the event is checked like any other own-move echo, so it
 * is dropped while the source is filled and recorded as the user's rename once the source is empty.
 * With the target free in the device's records a user's rename onto it is the ordinary case, so an
 * empty source is taken for one here even when a later event could explain it (`emptiedSince`
 * decides only while the device still holds the moved file at the target).
 */
function ownMoveAlong(state: DeviceState, from: VaultPath, to: VaultPath): OwnMove | null {
  const remembered = state.ownMoves.find((m) => m.fromPath === from && m.toPath === to);
  if (remembered !== undefined) return remembered;
  for (const intent of storeOf(state).intents) {
    for (const step of intent.steps ?? []) {
      if (step.temporaryPath !== null || step.state !== "done") continue;
      if (step.fromPath === from && step.toPath === to) {
        return { fileId: step.fileId, fromPath: step.fromPath, toPath: step.toPath };
      }
    }
  }
  return null;
}

/**
 * FR-130, FR-136 (delete audit, case R6): the source of a rename event that matches `move`, a move
 * of the device's own, is empty at its check because of what the user did after that event reached
 * the core, not because the event emptied it.
 *
 * This is decided only while the device still holds, at the move's target, the file the move put
 * there. The event is then a user's rename only if the user put another file onto that file's
 * path, which needs that file to have left the target with no event the device recorded. With the
 * target free in the device's records, a user's rename onto it is the ordinary case, and the
 * events below can follow it just as well (a new file at the source, renamed or deleted in turn),
 * so an empty source is left to mean a user's rename there, as before.
 *
 * The events still waiting all reached the core after the checked one. A user's rename from the
 * source or from a folder above it, or a user's delete there, took a file away from the source, so
 * the source held a file after the checked event arrived. A user's rename would have left it
 * empty: the event got through because the source was filled again, which is the echo FR-130
 * names. Recording it would move the file the device holds at the source, which the user moved
 * elsewhere or deleted, onto the path of the file the device moved.
 *
 * The first waiting event that speaks of the source decides. A user's rename onto it, or of a
 * folder that brings a file to it, shows the source was free before, as a user's rename leaves
 * it: nothing is concluded and the checked event is recorded as the user's rename. A save at the
 * source decides nothing: the echo of the device's own write that filled the source follows the
 * rename echo to the core, since the rename event ended the path's pending echo (FR-130), and it
 * cannot be told from a user's save without comparing content. A rename that may be the echo of
 * another move of the device's own says nothing of the user (`userRenameOnto`), and neither does
 * the echo of the device's own removal (`PendingEvent.own`) or a folder rename that left the file
 * at the source behind (`PendingEvent.except`).
 */
function emptiedSince(state: DeviceState, move: OwnMove): boolean {
  const atTarget = subjectAt(storeOf(state), move.toPath);
  if (atTarget.kind !== "file" || atTarget.binding.fileId !== move.fileId) return false;
  const { paths } = state.settings;
  const from = move.fromPath;
  const holds = (folder: VaultPath): boolean => folder === from || paths.isAncestor(folder, from);
  for (const event of state.events) {
    if (event.kind === "delete") {
      if (event.own !== true && holds(event.path)) return true;
      continue;
    }
    if (event.kind !== "rename") {
      // A rename the device turned into a create at its target (`forgetEventsAt`) is still one.
      if (event.kind !== "create" || event.renamedFrom === undefined) continue;
      if (ownMoveAlong(state, event.renamedFrom, event.path) !== null) continue;
      if (holds(event.path)) return false;
      continue;
    }
    if (ownMoveAlong(state, event.path, event.toPath) !== null) continue;
    if (holds(event.path)) {
      if ((event.except ?? []).includes(from)) continue;
      return true;
    }
    if (holds(event.toPath)) return false;
  }
  return false;
}

// The device's own removals (FR-144, INV-3).

/** Removals kept for matching. An echo older than this many later removals is no longer expected. */
const OWN_REMOVES_KEPT = 256;

/**
 * The removal the step of `intent` the vault just applied made, which the platform reports as a
 * delete event at that path: a `remove` or `remove-held`, the source of a write that changes the
 * path, a group member sent out of the vault to its temporary path, and a move whose target
 * already held the moved bytes, which only removes the source. A move inside the vault is reported
 * as a rename (`movesOf`), and a step that found its work done removed nothing.
 */
function removalsOf(intent: VaultIntent): OwnRemoval[] {
  const sameBytes = (source: ExpectedContent, target: ExpectedContent): boolean =>
    source !== "absent" && source === target;
  if (intent.steps !== null) {
    const step = intent.steps[intent.nextStep];
    if (step === undefined || step.state !== "pending") return [];
    if (step.temporaryPath !== null) return [{ path: step.fromPath, sure: true }];
    return sameBytes(step.expectedSource, step.expectedTarget)
      ? [{ path: step.fromPath, sure: true }]
      : [];
  }
  if (intent.action === "remove" || intent.action === "remove-held") {
    return [{ path: intent.path, sure: true }];
  }
  if (intent.toPath === null || intent.toPath === intent.path) return [];
  // Seed 170: a file with no local copy is written at its new path, and its old path, expected
  // empty, is vacated all the same.
  if (intent.action === "write") {
    return [{ path: intent.path, sure: intent.expectedSource !== "absent" }];
  }
  if (intent.action !== "move") return [];
  return sameBytes(intent.expectedSource, intent.expectedTarget)
    ? [{ path: intent.path, sure: true }]
    : [];
}

/** An event that shows a file arriving at `path`: a save there or a rename onto it or above it. */
function showsArrivalAt(state: DeviceState, event: PendingEvent, path: VaultPath): boolean {
  if (event.kind === "create" || event.kind === "modify") return event.path === path;
  if (event.kind !== "rename") return false;
  return event.toPath === path || state.settings.paths.isAncestor(event.toPath, path);
}

/**
 * A `vault-apply` result returned: the vault applied a step in which the device itself removed a
 * local file. The platform reports that removal as a delete event like any other, and a delete
 * event carries only its path. It is the device's own echo and never the user's delete of
 * anything, least of all of another file the device still has bound at the path, whose local file
 * had left it unseen (seeds 368, 32 and 291: the echo of a pulled delete's removal was queued as
 * the delete of the other file bound there; FR-045, INV-3).
 *
 * The device tells its echo from a user's delete by order and by count. The step checked what the
 * path held, so the path was empty the moment it was applied, and a delete event received before
 * `vault-apply` was emitted (`eventsBeforeApply`) was about an earlier file and stays as it is.
 * Each applied removal accounts for exactly one delete event received after that: the first one
 * already waiting, or else the next to arrive (`ownRemovalEcho`). That event is marked
 * (`PendingEvent.own`): it keeps its place in the list and its check, which names no file. A
 * second delete event there is the user's, of a file that came to the path after the removal.
 *
 * A removal that is not `sure` (`OwnRemoval`) may have no echo at all. It accounts for a delete
 * event only while no event has shown a file arriving at the path: the path was empty, so a
 * user's delete there follows such an event, and is never taken for the echo.
 */
export function noteOwnRemoval(state: DeviceState, result: unknown): DeviceState {
  const job = state.job;
  if (job === null || state.store === null) return state;
  if (job.kind !== "intent" && job.kind !== "held-removal") return state;
  if ((result as { kind?: unknown } | null)?.kind !== "applied") return state;
  const intent = state.store.intents.find((i) => i.intentId === job.intentId);
  if (intent === undefined) return state;
  const before = job.eventsBeforeApply ?? state.events.length;
  let next = state;
  for (const removal of removalsOf(intent)) {
    const since = next.events
      .map((event, index) => ({ event, index }))
      .filter(({ index }) => index >= before);
    const echo = since.find(
      ({ event }) => event.kind === "delete" && event.path === removal.path && event.own !== true,
    );
    const refilled = since.find(({ event }) => showsArrivalAt(next, event, removal.path));
    if (!removal.sure && refilled !== undefined && (echo?.index ?? Infinity) > refilled.index) {
      continue;
    }
    next =
      echo === undefined
        ? { ...next, ownRemoves: [...next.ownRemoves, removal].slice(-OWN_REMOVES_KEPT) }
        : markOwnDelete(next, echo.index);
  }
  return next;
}

/**
 * The waiting delete event at `index` is the device's own echo (`PendingEvent.own`). An event
 * marked in place is still that event to the record of the events received before a change of
 * selective-sync rules (data-model 3.10, `capabilities.receivedBefore`).
 */
function markOwnDelete(state: DeviceState, index: number): DeviceState {
  const event = state.events[index];
  if (event === undefined || event.kind !== "delete") return state;
  const marked: PendingEvent = { ...event, own: true };
  const events = state.events.map((e, i) => (i === index ? marked : e));
  const received = state.capabilities.receivedBefore;
  if (received === undefined || !received.includes(event)) return { ...state, events };
  const receivedBefore = received.map((e) => (e === event ? marked : e));
  return { ...state, events, capabilities: { ...state.capabilities, receivedBefore } };
}

/**
 * A vault event arrives. A delete event at a path the device removed a file from itself, whose
 * delete event has not arrived yet (`noteOwnRemoval`), is that removal's echo: the removal is
 * accounted for and the event is returned marked (`PendingEvent.own`). Any other event is returned
 * as it is; one that shows a file arriving at a path ends the removals there that were not `sure`
 * of an echo.
 */
export function ownRemovalEcho(
  state: DeviceState,
  event: PendingEvent,
): { readonly state: DeviceState; readonly event: PendingEvent } {
  if (state.ownRemoves.length === 0) return { state, event };
  if (event.kind === "delete") {
    const at = state.ownRemoves.findIndex((r) => r.path === event.path);
    if (at < 0) return { state, event };
    return {
      state: { ...state, ownRemoves: state.ownRemoves.filter((_, i) => i !== at) },
      event: { ...event, own: true },
    };
  }
  const ownRemoves = state.ownRemoves.filter(
    (r) => r.sure || !showsArrivalAt(state, event, r.path),
  );
  if (ownRemoves.length === state.ownRemoves.length) return { state, event };
  return { state: { ...state, ownRemoves }, event };
}

/** `vault-hash` returned for the target of a rename that matched one of the device's own moves. */
export function onRenameChecked(
  state: DeviceState,
  job: Extract<RecordJob, { stage: "rename-check" }>,
  hash: ContentHash | null,
  env: DeviceEnv,
): DeviceState {
  const ended = endJob(state);
  const subject = subjectAt(storeOf(ended), job.path);
  const move = needsEchoCheck(ended, subject, job.path, job.toPath);
  // A user's rename leaves its source empty; the echo got through because the source was filled.
  // It is the same echo when an event of the user's, waiting behind it, has emptied the source
  // since: that event is recorded for the file there, and this one moves no file (audit R6).
  if (move !== null && (hash !== null || emptiedSince(ended, move))) {
    return forgetOwnMove(ended, move);
  }
  const marks: RenameMarks = {
    subject: job.subject,
    wrote: job.wrote,
    vacated: job.vacated,
    madeInside: job.madeInside,
    madeOutside: job.madeOutside,
  };
  return recordRename(
    ended,
    env,
    job.path,
    job.toPath,
    true,
    [],
    undefined,
    undefined,
    marks,
    job.mark,
  );
}

// What a waiting rename was about (FR-136).

/**
 * What a rename event carries about the time it waited (`PendingEvent.subject`, `wrote`,
 * `vacated`, `madeInside`, `madeOutside`).
 */
export interface RenameMarks {
  readonly subject?: QueueFileRef | undefined;
  readonly wrote?: readonly FileId[] | undefined;
  readonly vacated?: readonly VaultPath[] | undefined;
  readonly madeInside?: true | undefined;
  readonly madeOutside?: MadeOutside | undefined;
}

function related(state: DeviceState, a: VaultPath, b: VaultPath): boolean {
  const { paths } = state.settings;
  return a === b || paths.isAncestor(a, b) || paths.isAncestor(b, a);
}

/**
 * FR-136, FR-018 (seed 183): the file a rename event from `from` is about, decided when the event
 * reaches the core, from what the device holds at that path then. A rename may wait behind a pull
 * page, a download or a reconcile, and that work may put another file at the path the user's file
 * just left; the bindings at recording time then name a file the user never moved. The event
 * carries the answer (`PendingEvent.subject`) and its recording uses it (`subjectStill`).
 *
 * The device answers only when what it holds says what the vault held: no step of its own may be
 * moving a file at the path (an open intent there, or a move of its own this event may be the
 * echo of, FR-130), and no earlier event still to be recorded changes what stands there (a rename
 * from, onto, above or below the path, or a delete at it). Otherwise it returns undefined and the
 * rename is recorded as before, from what stands at the path then. A file reported missing there
 * was not there to move (owner decision AA), and neither was a create found absent (decision AH).
 */
export function subjectOnArrival(
  state: DeviceState,
  from: VaultPath,
  to: VaultPath,
): QueueFileRef | undefined {
  const store = state.store;
  if (store === null) return undefined;
  if (ownMoveAlong(state, from, to) !== null) return undefined;
  if (openIntentAt(store, from) !== null || state.kept.includes(from)) return undefined;
  const job = state.job;
  if (job !== null && job.kind === "record") {
    // The event being recorded now is no longer in the list, and comes before this one.
    if (job.stage === "delete-check" && job.path === from) return undefined;
    if (job.stage === "rename-check" || job.stage === "members-check") {
      if (related(state, job.path, from) || related(state, job.toPath, from)) return undefined;
    }
  }
  const earlier = (event: PendingEvent): boolean =>
    event.kind === "rename"
      ? related(state, event.path, from) || related(state, event.toPath, from)
      : event.kind === "delete" && event.path === from;
  if (state.events.some(earlier)) return undefined;
  const subject = newFileOverMissing(store, subjectAt(store, from), from);
  if (subject.kind === "file") return { kind: "file", file: subject.binding.fileId };
  if (subject.kind === "queued" && !createFoundAbsent(state, subject.create)) {
    return { kind: "queued", operationId: subject.create.operationId };
  }
  return undefined;
}

/**
 * The file a waiting rename was about when it arrived (`subjectOnArrival`), while it still stands
 * at `from`: a bound file the device holds there whose newest queued operation is not a delete,
 * or a queued create whose file is there after its queued moves. Null when the event carries no
 * such file, or the file has left the path, ended or changed hands since: an acknowledged create
 * is a bound file, and the rename is then recorded from what stands at the path, as before.
 */
function subjectStill(
  state: DeviceState,
  store: DeviceStoreSnapshot,
  from: VaultPath,
  subject: QueueFileRef | undefined,
): Subject | null {
  if (subject === undefined) return null;
  if (subject.kind === "file") {
    const binding = bindingOfFile(store.bindings, subject.file) ?? null;
    if (binding === null || !isLive(binding) || binding.path !== from) return null;
    if (binding.pending !== null || neverHeld(binding)) return null;
    if (lastItemOn(store.queue, fileKey(subject.file))?.kind === "delete") return null;
    return { kind: "file", binding };
  }
  const create = queuedItem(store.queue, subject.operationId) ?? null;
  if (create === null || create.kind !== "create" || create.status === "blocked") return null;
  if (localPathOfCreate(store.queue, create) !== from) return null;
  if (lastItemOn(store.queue, createKey(create.operationId))?.kind === "delete") return null;
  return createFoundAbsent(state, create) ? null : { kind: "queued", create };
}

/**
 * The store as the user's rename saw it: without the files the device itself put at the rename's
 * source after the event had reached the core (`PendingEvent.wrote`). The rename moved none of
 * them, so the file it moved is looked for among the others.
 */
export function withoutWritten(
  store: DeviceStoreSnapshot,
  wrote: readonly FileId[] | undefined,
): DeviceStoreSnapshot {
  if (wrote === undefined || wrote.length === 0) return store;
  return { ...store, bindings: store.bindings.filter((b) => !wrote.includes(b.fileId)) };
}

/**
 * The file a waiting rename was marked as having moved away from `from` (`PendingEvent.left`,
 * seed 301), while it is still bound there and its newest queued operation is not a delete. The
 * device has since written another file at that path, and the rename is not of that file.
 */
function leftSubject(
  store: DeviceStoreSnapshot,
  from: VaultPath,
  left: FileId | undefined,
): Subject | null {
  if (left === undefined) return null;
  const binding = bindingOfFile(store.bindings, left) ?? null;
  if (binding === null || !isLive(binding) || binding.path !== from || binding.pending !== null) {
    return null;
  }
  if (lastItemOn(store.queue, fileKey(left))?.kind === "delete") return null;
  return { kind: "file", binding };
}

/**
 * FR-045, FR-119 (seed 309): the file a rename from a path moved is never a queued create the
 * startup scan found absent there and no vault event has brought back: its file is not at the path.
 * The file that was there is one the device has no record of at that path, such as a file the user
 * moved out of the synced set and the device keeps there unsynced, or one that came with a renamed
 * folder. It is recorded where the rename put it, as a new file inside the synced set
 * (`releaseExclusionsUnder`, and the create event a rename of an unknown file leaves).
 */
function absentCreateOnly(state: DeviceState, subject: Subject): boolean {
  return subject.kind === "queued" && createFoundAbsent(state, subject.create);
}

/** A file an earlier rename took from `fromPath`, and where the rename being recorded found it. */
interface ChainedFile extends MovedFile {
  readonly via: VaultPath;
}

/**
 * FR-018, FR-136: the files this rename moved on from where an earlier rename of the user's had put
 * them, though the rows still have them where that one found them. The earlier rename was recorded
 * after this one had changed the vault and before its event arrived, so the listing taken for it
 * (decision Y) showed the files at neither place and it left them where they were bound, reported
 * missing. Both renames are then one move of each file, from that path to its last one.
 *
 * The stamp of the event says which files they are: the same local files the earlier event moved,
 * with nothing saved, deleted or renamed at their paths between (data-model 3.11), each where that
 * rename would have put it (`VolatileWork.leftByRename`). Without a stamp nothing is guessed. The
 * listing taken for this rename must agree (`broughtOn`).
 */
function chainedFiles(
  state: DeviceState,
  from: VaultPath,
  to: VaultPath,
  except: readonly VaultPath[],
  marks: RenameMarks,
  mark: EventMark | undefined,
): ChainedFile[] {
  // What was renamed inside a folder the rules excluded is decided by that alone (decision BE).
  if (marks.madeOutside === "within") return [];
  const store = storeOf(state);
  const out: ChainedFile[] = [];
  for (const { named, from: via, to: toPath } of stampedMoves(state, mark, from, to)) {
    if (except.includes(via) || marks.vacated?.includes(toPath) === true) continue;
    if (openIntentAt(store, via) !== null || openIntentAt(store, toPath) !== null) continue;
    const left = state.work.leftByRename ?? [];
    if (!left.some((l) => l.at === via && sameRef(l.ref, named))) continue;
    if (named.kind === "file") {
      const binding = bindingOfFile(store.bindings, named.file);
      if (binding === undefined || !isLive(binding) || binding.path === via) continue;
      if (!missingAt(store, binding, binding.path)) continue;
      if (binding.pending !== null || notHeldLocally(store, binding)) continue;
      if (marks.wrote?.includes(named.file) === true || deleteHeld(store, binding)) continue;
      if (lastItemOn(store.queue, fileKey(named.file))?.kind === "delete") continue;
      out.push({ ref: named, binding, fromPath: binding.path, toPath, via });
      continue;
    }
    const create = queuedItem(store.queue, named.operationId);
    if (create === undefined || create.kind !== "create" || create.status === "blocked") continue;
    if (createFoundAbsent(state, create)) continue;
    if (lastItemOn(store.queue, createKey(create.operationId))?.kind === "delete") continue;
    const local = localPathOfCreate(store.queue, create);
    if (local === null || local === via) continue;
    out.push({ ref: named, binding: null, fromPath: local, toPath, via });
  }
  return out;
}

/** How many are kept: a folder renamed again soon is recorded long before so many more are left. */
const LEFT_BY_RENAME_KEPT = 1024;

/** The state with `files` left by the rename being recorded, each in place of an earlier note of it. */
function noteLeft(state: DeviceState, files: readonly MovedFile[]): DeviceState {
  if (files.length === 0) return state;
  const others = (state.work.leftByRename ?? []).filter(
    (l) => !files.some((file) => sameRef(file.ref, l.ref)),
  );
  const now = files.map((file) => ({ ref: file.ref, at: file.toPath }));
  return changeWork(state, { leftByRename: [...others, ...now].slice(-LEFT_BY_RENAME_KEPT) });
}

/**
 * Whether the listing taken for a rename agrees that it moved `file` (`chainedFiles`): the file is at
 * its last path, or a waiting event took it on from there, and a queued create's file is not where
 * the rows have it. What stands at a missing file's old path is a new file's (decision AA).
 */
function broughtOn(state: DeviceState, file: ChainedFile, listed: ReadonlySet<VaultPath>): boolean {
  if (!listed.has(file.toPath) && !leavesLater(state, file.toPath)) return false;
  return file.binding !== null || !listed.has(file.fromPath);
}

/**
 * A rename becomes a `move`, or a `folder-move` for a folder (FR-018). The binding's path changes
 * in the same commit, so it always names the file's current local path (FR-130). A move out of the
 * synced set is a delete marked as such (FR-045).
 */
function recordRename(
  state: DeviceState,
  env: DeviceEnv,
  from: VaultPath,
  to: VaultPath,
  echoChecked = false,
  except: readonly VaultPath[] = [],
  left?: FileId,
  listed?: ReadonlySet<VaultPath>,
  marks: RenameMarks = {},
  mark?: EventMark,
): DeviceState {
  const store = storeOf(state);
  const { paths } = state.settings;
  const vacated = marks.vacated ?? [];
  const marked = leftSubject(store, from, left);
  // The file the event was about when it arrived, else the file standing at the source now,
  // never one the device put there while the event waited (FR-136, seeds 183 and 951).
  const seen = withoutWritten(store, marks.wrote);
  const carried = subjectStill(state, seen, from, marks.subject);
  const found = movedFromMissing(state, seen, subjectAt(seen, from), from);
  const subject =
    marked ?? carried ?? (absentCreateOnly(state, found) ? ({ kind: "none" } as const) : found);
  // A marked rename left its source empty, so it is the user's and no echo of a move of ours.
  if (!echoChecked && marked === null && needsEchoCheck(state, subject, from, to) !== null) {
    const job: RecordJob = {
      kind: "record",
      stage: "rename-check",
      path: from,
      toPath: to,
      ...(mark === undefined ? {} : { mark }),
      ...(marks.subject === undefined ? {} : { subject: marks.subject }),
      ...(marks.wrote === undefined ? {} : { wrote: marks.wrote }),
      ...(marks.vacated === undefined ? {} : { vacated: marks.vacated }),
      ...(marks.madeInside === undefined ? {} : { madeInside: marks.madeInside }),
      ...(marks.madeOutside === undefined ? {} : { madeOutside: marks.madeOutside }),
    };
    return startJob(state, job, [{ kind: "vault-hash", path: from }]);
  }
  const draft = new Draft(store);
  // FR-045, SP-039 (seeds 2793, 1413): a rename made while the rules the device held kept its
  // target in the synced set is a move inside it, also when it is recorded under rules read since.
  // The mirror of it (seed 1310): one made while those rules excluded its target left the synced
  // set, or stayed outside it (decision BE), also when the rules read since include the target.
  const leaving =
    marks.madeOutside !== undefined || (!isSyncedPath(state, to) && marks.madeInside !== true);
  const within =
    marks.madeOutside === undefined
      ? underExcludedFolder(state, from)
      : marks.madeOutside === "within";
  // FR-044: moving a refused file away is the user's fix. Its refused create, the items naming it
  // and its blocked item are cleared, and the file at its new path is recorded as a new file.
  const refused = refusedCreates(store.queue, store.blocked).filter(
    (r) => r.path === from || paths.isAncestor(from, r.path),
  );
  for (const { create } of refused) clearRefusedCreate(draft, create);
  const fixes: PendingEvent[] = refused.map((r) => ({
    kind: "create",
    path: renamedPath(r.path, from, to),
  }));
  fixes.push(...unreadUnder(state, from, to, [...except, ...vacated]));
  const commit = (next: DeviceState): DeviceState => {
    const withFixes = prependEvents(withoutUnreadUnder(next, from), fixes);
    return draft.isEmpty() ? withFixes : runEffects(withFixes, commitEffect(draft.transaction()));
  };
  const toFetch = releaseExclusionsUnder(draft, state, from, to);
  // Owner decision BE (FR-045): a rename from under a folder the rules exclude to a path outside
  // the synced set is not a move out of it. What the user does there is not synced.
  if (leaving && subject.kind !== "none" && within) {
    leftUnderExclusion(draft, state, subject);
    return commit(state);
  }
  if (subject.kind !== "none") {
    if (leaving) {
      leaveSyncedSet(draft, env, subject, to);
      return commit(state);
    }
    const ref: QueueFileRef =
      subject.kind === "file"
        ? { kind: "file", file: subject.binding.fileId }
        : { kind: "queued", operationId: subject.create.operationId };
    const base = subject.kind === "file" ? subject.binding.base : null;
    const member: QueueMember = { target: ref, base, toPath: to, derivedFromPath: from };
    draft.putItem(
      newItem(env, store, {
        kind: "move",
        target: { kind: "members", members: [member] },
        base,
        derivedFromHash: null,
        derivedFromPath: from,
      }),
    );
    const moved =
      subject.kind === "file"
        ? {
            ...subject.binding,
            path: to,
            canonicalKey: paths.canonicalKey(to),
            needsCurrent: subject.binding.needsCurrent || toFetch.has(subject.binding.fileId),
          }
        : null;
    if (moved !== null && vacated.includes(to)) {
      passThrough(draft, moved);
      return commit(state);
    }
    if (subject.kind === "file" && moved !== null) {
      // The user moved this file's local file onto the path. The queued move says so while it
      // waits (`arrivedAt`), and the local write order says so once it is acknowledged.
      draft.putHolder(moved);
      endMissingAt(draft, subject.binding.fileId, from);
    }
    replaceFilesAt(draft, to, subject.kind === "file" ? subject.binding.fileId : null);
    // FR-045, decision M (seed 778): a save the user made in the file while its path was outside
    // the synced set was not recorded. The file is inside now, so it is read where the rename put
    // it, as a folder that comes out of an exclusion is scanned (below). FR-044 (seed 3560): so is a
    // save of the file that a refusal at the path it left withheld.
    const unrecorded = !isSyncedPath(state, from) || savesWithheldAt(store, from, subject);
    if (!vacated.includes(to) && unrecorded) {
      fixes.push({ kind: "modify", path: to });
    }
    return commit(state);
  }
  // The refused file itself moved: its fix is recorded as a new file. The source was a file, so
  // the rename is never a folder move, whatever the device has bound under that path (FR-044).
  if (refused.some((r) => r.path === from)) return commit(state);
  const under = filesUnder(state, from, to, except, marks.wrote);
  // A path the rows have a file of the rename at is that file's.
  const stamped = chainedFiles(state, from, to, except, marks, mark).filter(
    (file) => !under.some((u) => u.fromPath === file.via),
  );
  const asks = stamped.length > 0 || under.some((file) => file.binding !== null);
  if (listed === undefined && asks) {
    // Owner decision Y: the vault is listed first, so only files really there are moved.
    const job: RecordJob = {
      kind: "record",
      stage: "members-check",
      path: from,
      toPath: to,
      ...(mark === undefined ? {} : { mark }),
      except,
      left: left ?? null,
      ...(marks.wrote === undefined ? {} : { wrote: marks.wrote }),
      ...(marks.vacated === undefined ? {} : { vacated: marks.vacated }),
      ...(marks.madeInside === undefined ? {} : { madeInside: marks.madeInside }),
      ...(marks.madeOutside === undefined ? {} : { madeOutside: marks.madeOutside }),
    };
    return startJob(state, job, [{ kind: "vault-list" }]);
  }
  // Decision BM: a new file saved where a deleted file's refusal withheld it moved with the folder,
  // and no binding or event names it. It is read where the folder put it, as for a file's rename.
  fixes.push(...withheldUnder(state, store, from, to, [...except, ...(marks.vacated ?? [])]));
  const chained = stamped.filter((file) => listed !== undefined && broughtOn(state, file, listed));
  const rest = under.filter((file) => !chained.some((c) => sameRef(c.ref, file.ref)));
  const stayed = rest.filter((file) => stayedBehind(state, file, listed));
  for (const file of stayed) keepMissing(draft, file.binding);
  for (const file of chained) {
    if (file.binding !== null) endMissingAt(draft, file.binding.fileId, file.fromPath);
    // A save made on the way was read where the file no longer was, so the file is read now.
    if (isSyncedPath(state, file.toPath)) fixes.push({ kind: "modify", path: file.toPath });
  }
  const moved: MovedFile[] = [
    ...rest.filter((file) => !stayed.includes(file)),
    ...chained.filter((file) => file.fromPath !== file.toPath),
  ];
  // What came along unrecorded, as a new file or a refused one, is found by a scan.
  const onward = stamped.filter((file) => listed !== undefined && !chained.includes(file));
  const noted = noteLeft(state, [
    ...onward,
    ...stayed.filter((file) => !onward.some((o) => sameRef(o.ref, file.ref))),
  ]);
  const after = chained.length > 0 ? changeWork(noted, { scanDue: true }) : noted;
  if (moved.length === 0 && chained.length > 0) return commit(after);
  if (moved.length === 0) {
    // Nothing known moved, so whatever is at the new path is new to this device. A folder the
    // device knew nothing about may hold many files, and a read of the folder's path finds none,
    // so a scan lists them and records each as a new file. A scan never infers a delete (FR-045).
    return commit(
      changeWork(prependEvents(after, [{ kind: "create", path: to }]), { scanDue: true }),
    );
  }
  const subjectOf = (file: MovedFile): Exclude<Subject, { kind: "none" }> =>
    file.binding !== null
      ? { kind: "file", binding: file.binding }
      : {
          kind: "queued",
          create: store.queue.find(
            (q) => file.ref.kind === "queued" && q.operationId === file.ref.operationId,
          ) as QueueItem,
        };
  // Owner decision BE, member by member: the renamed folder may itself be synced.
  const inside = moved.filter(
    (file) =>
      marks.madeInside !== true &&
      (marks.madeOutside === "within" ||
        (underExcludedFolder(state, file.fromPath) && !isSyncedPath(state, file.toPath))),
  );
  for (const file of inside) leftUnderExclusion(draft, state, subjectOf(file));
  const carriedOn = moved.filter((file) => !inside.includes(file));
  if (leaving) {
    for (const file of carriedOn) leaveSyncedSet(draft, env, subjectOf(file), file.toPath);
    return commit(after);
  }
  // Nothing of the folder is sent. Unsent files it brought out of an exclusion are found by a scan.
  if (carriedOn.length === 0) return commit(changeWork(after, { scanDue: true }));
  const members: QueueMember[] = carriedOn.map((file) => ({
    target: file.ref,
    base: file.binding?.base ?? null,
    toPath: file.toPath,
    derivedFromPath: file.fromPath,
  }));
  const target: QueueTarget = { kind: "members", members };
  // A file renamed on alone is one move, from where the server has it.
  const [alone] = chained.some((file) => file.via === from) ? members : [];
  draft.putItem(
    newItem(env, store, {
      kind: alone === undefined ? "folder-move" : "move",
      target,
      base: alone === undefined ? null : alone.base,
      derivedFromHash: null,
      derivedFromPath: alone === undefined ? from : alone.derivedFromPath,
    }),
  );
  const passed = carriedOn.filter((file) => file.binding !== null && vacated.includes(file.toPath));
  for (const file of carriedOn) {
    if (file.binding === null) continue;
    const at = {
      ...file.binding,
      path: file.toPath,
      canonicalKey: paths.canonicalKey(file.toPath),
      // FR-049 (user-choices seed 580): as for a file's own move, its excluded revision is fetched now.
      needsCurrent: file.binding.needsCurrent || toFetch.has(file.binding.fileId),
    };
    if (passed.includes(file)) {
      passThrough(draft, at);
      continue;
    }
    draft.putHolder(at);
    // The listing shows the file at the folder's new place: a missing item a pulled write
    // recorded at its old path while this event waited is stale (seed 18, `endMissingAt`).
    // So is one of a file that a rename still waiting took on from there.
    if (listed?.has(file.toPath) || renamedOn(state, file.toPath)) {
      endMissingAt(draft, file.binding.fileId, file.fromPath);
    }
  }
  const arrived = new Set(
    carriedOn.flatMap((file) => (file.binding === null ? [] : [file.binding.fileId])),
  );
  for (const file of carriedOn) {
    if (!passed.includes(file)) replaceFilesAt(draft, file.toPath, null, arrived);
    // FR-044 (seed 3560): a save withheld at the member's refused path goes on with the folder.
    if (!passed.includes(file) && savesWithheldAt(store, file.fromPath, subjectOf(file))) {
      fixes.push({ kind: "modify", path: file.toPath });
    }
  }
  // FR-045, decisions I and M: the folder came out of a folder the rules exclude, or brought one
  // along under a name they do not exclude. A file the user saved there under the rule has no
  // binding and no event, so a scan finds it and records it as a new file, as when the rules
  // include a folder again (`rescanIfWidened`).
  const rules = state.capabilities.rules;
  const widened =
    underExcludedFolder(state, from) ||
    (rules?.excludedFolders.some((folder) => paths.isAncestor(from, folder)) ?? false);
  return commit(widened ? changeWork(after, { scanDue: true }) : after);
}

/**
 * FR-136, FR-119 (seeds 692 and 913): the user's rename brought bound file `moved` to its new
 * path, and the file left that path again before the device put another file there, after the
 * rename event had reached the core (`PendingEvent.vacated`). The user's move is
 * recorded and the binding names the path the move gave the file, but its local file is not
 * there: the bytes at the path are the device's own write for the other file. So the moved file
 * is reported missing at that path, as a file gone with no event (FR-119), rather than made the
 * holder of the path, and the files bound there keep what they hold (`replaceFilesAt` is not
 * applied). The written file then holds the path (`heldOverMissing`), a read there is never the
 * moved file's content, and a waiting event that took the file on from the path (a rename from
 * it, a rename of its folder, or the user's delete) is recorded for it and ends the item. Only
 * an item for a held delete (FR-074) is kept as it is.
 */
function passThrough(draft: Draft, moved: Binding): void {
  const item = missingOf(draft.missing(), moved.fileId);
  draft.putBinding(moved);
  if (item !== undefined && item.holdId !== null) return;
  draft.putMissing({ fileId: moved.fileId, path: moved.path, holdId: null });
}

/**
 * Owner decision Q for a file whose create was still queued when the user moved another file onto
 * its path (seeds 364, 252): the other file, a queued create or a bound file, was put at `path`
 * by a queued move recorded after this create last put its own file there. The bytes at the path
 * are the moved file's, so the file this create's acknowledgement binds holds no content there
 * (`neverHeld`): the create's staged content is still sent, the file is bound where the server
 * holds it, and it is fetched once the path is free.
 */
export function createReplacedAt(
  store: Pick<DeviceStoreSnapshot, "bindings" | "queue">,
  create: QueueItem,
  path: VaultPath,
): boolean {
  const own = Math.max(
    create.position,
    arrivedAt(store.queue, createKey(create.operationId), path),
  );
  const holder = liveCreateAt(store.queue, path);
  if (holder !== null && holder.operationId !== create.operationId) {
    return arrivedAt(store.queue, createKey(holder.operationId), path) > own;
  }
  return bindingsNaming(store.bindings, path).some(
    (b) => isLive(b) && b.pending === null && arrivedAt(store.queue, fileKey(b.fileId), path) > own,
  );
}

/**
 * Owner decision Q (2026-11-23, seed 364): the user moved a file onto `path`, where the device
 * has another synced file bound. The bytes at the path are now the moved file's, so from this
 * commit the other file holds no content there (`neverHeld`, data-model 3.2): nothing at the path
 * is taken for it, a save there is the moved file's, and nothing is sent to the server for it. It
 * is fetched back once the path is free (`canFetch`), and while the moved file's move stands
 * refused it waits as any never-held file does (rule 2a, owner decision B).
 *
 * Its queued operations stay queued with their staged content and are sent as they are, so an
 * unsent edit of it is never lost. A file with a missing item keeps it (owner decision AA), and a
 * file with a pending write, or whose newest queued operation is a delete, is left as it is.
 */
function replaceFilesAt(
  draft: Draft,
  path: VaultPath,
  moved: FileId | null,
  arrived: ReadonlySet<FileId> = new Set(),
): void {
  for (const other of bindingsNaming(draft.bindings(), path)) {
    if (!isLive(other) || other.pending !== null) continue;
    if (other.fileId === moved || arrived.has(other.fileId) || neverHeld(other)) continue;
    if (hasMissingItem(draft.missing(), other.fileId)) continue;
    if (lastItemOn(draft.queue(), fileKey(other.fileId))?.kind === "delete") continue;
    draft.putBinding({ ...other, needsCurrent: true, lastAck: null, heldContentSeq: 0n as Seq });
  }
}

/** `vault-list` returned for a folder rename with bound files under its source (decision Y). */
export function onMembersListed(
  state: DeviceState,
  job: Extract<RecordJob, { stage: "members-check" }>,
  files: readonly LocalFileInfo[],
  env: DeviceEnv,
): DeviceState {
  const listed = new Set<VaultPath>(files.map((file) => file.path));
  const left = job.left ?? undefined;
  const marks: RenameMarks = {
    wrote: job.wrote,
    vacated: job.vacated,
    madeInside: job.madeInside,
    madeOutside: job.madeOutside,
  };
  return recordRename(
    endJob(state),
    env,
    job.path,
    job.toPath,
    true,
    job.except,
    left,
    listed,
    marks,
    job.mark,
  );
}

/**
 * Owner decision Y (2026-11-23, seeds 873, 163): a bound file whose local copy is really absent
 * when the folder's rename is recorded did not move with the folder. The listing taken for this
 * rename has no file where the folder's move would have put it, no vault event still waiting
 * explains that (a delete there, or a rename from there or from a folder above it), and no step of
 * the device's own is moving a file at either path. Such a file is no member of the folder move:
 * it stays bound at its old path and no move or delete of it is sent (FR-044, FR-045, FR-119).
 * A file that did move is there, whatever missing item a pulled write recorded for it meanwhile.
 *
 * The same holds for a member that is a queued create with no binding (seed 101, orchestrator ruling
 * extending decision Y): when the listing has no file at its target, the create stays where it was
 * and its own create handles it (found absent under decision AH if the file is really gone). It is
 * never sent as moved, since the user made no such move (FR-044, FR-045).
 */
function stayedBehind(
  state: DeviceState,
  file: MovedFile,
  listed: ReadonlySet<VaultPath> | undefined,
): boolean {
  if (listed === undefined) return false;
  if (file.binding !== null && file.binding.pending !== null) return false;
  if (listed.has(file.toPath)) return false;
  const at = file.toPath;
  if (leavesLater(state, at)) return false;
  const store = storeOf(state);
  return openIntentAt(store, at) === null && openIntentAt(store, file.fromPath) === null;
}

/** A rename still waiting takes what is at `at` away. */
function renamedOn(state: DeviceState, at: VaultPath): boolean {
  const { paths } = state.settings;
  return state.events.some(
    (event) => event.kind === "rename" && (event.path === at || paths.isAncestor(event.path, at)),
  );
}

/** A vault event still waiting takes what is at `at` away: a delete there, or a rename from there. */
function leavesLater(state: DeviceState, at: VaultPath): boolean {
  const deleted = state.events.some((event) => event.kind === "delete" && event.path === at);
  return deleted || renamedOn(state, at) || state.kept.includes(at);
}

/**
 * A bound file found absent stays bound where it was, reported missing there as the startup scan
 * reports it (FR-119): no delete is inferred. A file the device never held is fetched instead, and
 * an item the file already has, at any path or for a held delete, is kept.
 */
function keepMissing(draft: Draft, binding: Binding | null): void {
  if (binding === null || neverHeld(binding)) return;
  if (hasMissingItem(draft.missing(), binding.fileId)) return;
  const item: MissingItem = { fileId: binding.fileId, path: binding.path, holdId: null };
  draft.putMissing(item);
}

/**
 * FR-119, FR-144 (seed 18): a pulled write found the file's local file gone and recorded it missing
 * at its path, because the user had just renamed it and that event was still waiting. The rename
 * event shows the file was at `from` and is now where the user put it, so it is not missing. A
 * held delete's missing item (FR-074) and an item at another path are kept.
 */
function endMissingAt(draft: Draft, file: FileId, from: VaultPath): void {
  const missing = missingOf(draft.missing(), file);
  if (missing !== undefined && missing.holdId === null && missing.path === from) {
    draft.removeMissing(file);
  }
}

/**
 * FR-125 (seeds 2469, 2483): the user renamed, alone or with a folder, the content a first write found
 * at its path after a restart and left there for its conflict copy. The device never held the file
 * that write is for, and the content was never recorded as it, so the rename moves no file of the
 * server's: recorded as its move, the user's own file, which may have come there while the device was
 * down, would take that file's name and its saves would be sent as its edits. So the wait ends, as
 * when the content left the path with no event (seed 84): the file is one never held that waits for
 * its path, or a tombstone when a pulled delete of it was seen (`deleteSeenAt`), and the rename is
 * then recorded as one of a file the device has no record of, found where the user put it. The
 * queued copy stays (FR-042). Returns null when nothing under the rename waits so.
 *
 * The same holds for what else takes the content from the path (owner decision BP, 2026-11-30): a
 * delete the check finds carried out deletes nothing of the server's, and the file is fetched again;
 * and another file the user renames onto the path holds it from then on.
 */
function releaseTornFirstWrites(
  state: DeviceState,
  event: Extract<PendingEvent, { kind: "rename" | "delete" }>,
): DeviceState | null {
  const store = storeOf(state);
  const { paths } = state.settings;
  const draft = new Draft(store);
  const found: PendingEvent[] = [];
  for (const intent of store.intents) {
    if (!intent.awaitingCopy || intent.action !== "write" || intent.toPath !== null) continue;
    const moved = event.kind === "rename" && paths.isAncestor(event.path, intent.path);
    const onto = event.kind === "rename" && event.toPath === intent.path;
    if (intent.path !== event.path && !moved && !onto) continue;
    const binding = bindingForCopy(store, intent);
    if (binding === undefined || binding.lastAck !== null || binding.heldContentSeq !== 0n)
      continue;
    draft.removeIntent(intent.intentId);
    const { deleteSeenAt, ...rest } = binding;
    const appliedSeq = seqMax(
      binding.appliedSeq,
      binding.pending?.appliedSeq ?? binding.appliedSeq,
    );
    if (deleteSeenAt !== undefined && deleteSeenAt >= binding.appliedSeq) {
      const ended = { ...rest, tombstone: true, needsCurrent: false, pending: null };
      for (const path of putTombstone(draft, ended, true)) found.push({ kind: "modify", path });
    } else draft.putBinding({ ...rest, appliedSeq, needsCurrent: true, pending: null });
    if (event.kind === "rename" && !onto) {
      found.push({ kind: "create", path: renamedPath(intent.path, event.path, event.toPath) });
    }
  }
  if (draft.isEmpty()) return null;
  return runEffects(prependEvents(state, [event, ...found]), commitEffect(draft.transaction()));
}

// The event list.

/**
 * Starts the recording of the first waiting event, or drops events that need no recording until one
 * starts work. Returns the state unchanged when the list is empty.
 */
export function processNextEvent(
  state: DeviceState,
  env: DeviceEnv,
  canTake: (event: PendingEvent) => boolean = () => true,
): DeviceState {
  let current = state;
  while (
    current.job === null &&
    current.outbox.length === 0 &&
    current.events.length > 0 &&
    canTake(current.events[0] as PendingEvent)
  ) {
    const event = current.events[0] as PendingEvent;
    current = { ...current, events: current.events.slice(1) };
    switch (event.kind) {
      case "create":
      case "modify":
        current = deferPastRename(current, event) ?? startContent(current, event);
        break;
      case "delete":
        current = saveReadAt(current, event.path);
        current = startDelete(
          current,
          event.path,
          event.spares,
          event.own,
          event.mark,
          event.madeInside,
        );
        break;
      case "rename": {
        const before = current;
        const released = releaseTornFirstWrites(current, event);
        current =
          released ??
          recordRename(
            current,
            env,
            event.path,
            event.toPath,
            false,
            event.except,
            event.left,
            undefined,
            {
              subject: event.subject,
              wrote: event.wrote,
              vacated: event.vacated,
              madeInside: event.madeInside,
              madeOutside: event.madeOutside,
            },
            event.mark,
          );
        if (released === null && !(current.job?.kind === "record")) {
          renameDecided(before, current, event, event.mark, null);
          current = echoNotAsked(current, event.mark);
        }
        break;
      }
      default:
        event satisfies never;
    }
  }
  return current;
}

/**
 * FR-136, FR-002: a save waiting ahead of a rename that changes which file is at its path is about
 * the file that was there before that rename, but a read now would find what the rename left. So
 * it is recorded just after that rename, at the path its file is at then: the rename's target when
 * the rename moved the file, or a folder holding it, away; the same path when the rename moved
 * another file onto it, where the read then names the file the rename recorded there. A delete at
 * the path ends the search: the file it was about left. When a later waiting event then shows the
 * user put another file at the path, a read now would find that file, so the save is dropped and
 * the delete and that later file are recorded under their own rules (FR-130). Otherwise the save is
 * recorded as before. Returns null when the save is to be recorded now.
 *
 * Seeds 692 and 913: when the rename's target is a path the device has since found empty and
 * written another file to (`PendingEvent.vacated`), the save's file is not there to read. The
 * save follows the file past the later waiting rename that took it on from that path, and is
 * dropped when the file was deleted there or left with no event: nothing of it can be read.
 */
function deferPastRename(
  state: DeviceState,
  event: Extract<PendingEvent, { kind: "create" | "modify" }>,
): DeviceState | null {
  const { paths } = state.settings;
  let at = event.path;
  // The file went on from a path it was renamed to before the device wrote another file there
  // (`PendingEvent.vacated`): a read at that path would find the device's own write.
  let passed = false;
  const holds = (folder: VaultPath): boolean => folder === at || paths.isAncestor(folder, at);
  for (let index = 0; index < state.events.length; index++) {
    const later = state.events[index] as PendingEvent;
    if (later.kind === "delete" && holds(later.path)) {
      if (passed) return state;
      const refilled = state.events
        .slice(index + 1)
        .some((e) =>
          e.kind === "rename" ? holds(e.toPath) : e.kind === "create" && e.path === at,
        );
      return refilled ? state : null;
    }
    if (later.kind !== "rename") continue;
    const away = holds(later.path);
    if (!away && !holds(later.toPath)) continue;
    const target = away ? renamedPath(at, later.path, later.toPath) : at;
    if (away && later.vacated?.includes(target) === true) {
      at = target;
      passed = true;
      continue;
    }
    // A save that went away with the user's rename came to `target` with it
    // (`PendingEvent.cameFrom`). The echo of a move the device applied itself says nothing of it.
    const moved: PendingEvent =
      away && ownMoveAlong(state, later.path, later.toPath) === null
        ? { kind: event.kind, path: target, cameFrom: at, ...markOf(event) }
        : { kind: event.kind, path: target, ...markOf(event) };
    const events = [...state.events.slice(0, index + 1), moved, ...state.events.slice(index + 1)];
    return { ...state, events };
  }
  return passed ? state : replacedByArrival(state, event);
}

/**
 * Owner decision Q, FR-136 (seed 938): a save that came to its path with a user's rename
 * (`PendingEvent.cameFrom`), where the device holds another synced file bound that the rename
 * did not bring there, is the arriving file's content, not an edit of the bound one. The rename
 * recorded no move for it (the device knew no file at the rename's source), so the bound file
 * would still look like the holder of the path. It is marked as holding nothing there and waits
 * for the path (`replaceFilesAt`), and the save is recorded as a new file. A file the rename
 * itself moved onto the path (a queued move from `cameFrom` to the path) is the one the save
 * is about and is edited as before. The evidence is the events alone, never the bytes (decision
 * Y). Returns null when the save is to be recorded as it stands.
 */
function replacedByArrival(
  state: DeviceState,
  event: Extract<PendingEvent, { kind: "create" | "modify" }>,
): DeviceState | null {
  const from = event.cameFrom;
  if (from === undefined) return null;
  const plan = planContent(state, event.path);
  if (plan === null || plan.kind !== "edit" || plan.target.kind !== "file") return null;
  const store = storeOf(state);
  const file = plan.target.file;
  // One move of two renames (`chainedFiles`) starts at the first path, where the save's stamp says
  // that the file it is about is the moved one.
  const local = stampedLocal(state, event.mark);
  const saved = local !== null && bindingOfFile(store.bindings, file)?.local === local;
  const brought = rowsBy(store.queue, QUEUE, "member", fileKey(file)).some(
    (q) =>
      q.target.kind === "members" &&
      q.target.members.some(
        (m) =>
          m.target.kind === "file" &&
          m.target.file === file &&
          m.toPath === event.path &&
          (m.derivedFromPath === from || saved),
      ),
  );
  if (brought) return null;
  const draft = new Draft(store);
  replaceFilesAt(draft, event.path, null);
  if (draft.isEmpty()) return null;
  // The save is recorded once the commit is done, as the new file it is.
  const plain: PendingEvent =
    event.found === true
      ? { kind: event.kind, path: event.path, found: true, ...markOf(event) }
      : { kind: event.kind, path: event.path, ...markOf(event) };
  return runEffects(prependEvents(state, [plain]), commitEffect(draft.transaction()));
}

/** Puts kept delete events back on the list once no open intent touches their path (FR-144). */
export function releaseKept(state: DeviceState): DeviceState {
  if (state.kept.length === 0 || state.store === null) return state;
  const store = state.store;
  const release = state.kept.filter((path) => openIntentAt(store, path) === null);
  if (release.length === 0) return state;
  const kept = state.kept.filter((path) => !release.includes(path));
  const own = state.keptOwn ?? [];
  const keptOwn = own.filter((path) => !release.includes(path));
  const keptSpares = (state.keptSpares ?? []).filter((k) => !release.includes(k.path));
  const marks = state.keptMarks ?? [];
  const keptMarks = marks.filter((k) => !release.includes(k.path));
  return prependEvents(
    {
      ...state,
      kept,
      ...(state.keptOwn === undefined ? {} : { keptOwn }),
      ...(state.keptSpares === undefined ? {} : { keptSpares }),
      ...(state.keptMarks === undefined ? {} : { keptMarks }),
    },
    release.flatMap((path): PendingEvent[] => {
      const kept = marks.filter((k) => k.path === path);
      // Each of the user's deletes kept there goes back with its own mark (data-model 3.11).
      const each = kept.length === 0 ? [{}] : kept.map((k) => markOf(k));
      if (own.includes(path)) return [{ kind: "delete", path, own: true, ...each[0] }];
      // The mark the event carried when it was kept goes back with it (case R7).
      const spares = keptSparesAt(state, path);
      const spared = spares.length === 0 ? {} : { spares };
      return each.map((mark) => ({ kind: "delete", path, ...spared, ...mark }));
    }),
  );
}

/**
 * Removes a delete event for `path` that arrived before the step touching that path settled,
 * whether it was kept or is still waiting in the list, and says whether there was one (FR-144).
 * The echo of a removal the device applied itself (`PendingEvent.own`) is no such event: it says
 * nothing of the user, and stays where it is. So does a waiting delete that is about another file
 * than the one the step expected at the path (`waitingDeleteOfMoved`), and a kept delete of another
 * file, which is put back with its mark later: its stamp says so (data-model 3.11), or, where the map
 * does not say, it is marked as sparing that file (`DeviceState.keptSpares`, case R7).
 */
export function takeKept(state: DeviceState, path: VaultPath): [DeviceState, boolean] {
  const moving = movingFrom(state, path);
  const files = moving.map((b) => b.fileId);
  const spared = keptSparesAt(state, path).some((file) => files.includes(file));
  const marks = state.keptMarks ?? [];
  const here = marks.filter((k) => k.path === path);
  const named = here.find((k) => stampNames(state, k.mark, moving) === true);
  const byRows = here.length === 0 || here.some((k) => stampNames(state, k.mark, moving) === null);
  const users = state.kept.includes(path) && !(state.keptOwn ?? []).includes(path);
  const kept = users && (named !== undefined || (byRows && !spared));
  const waiting = waitingDeleteOfMoved(state, path);
  if (!kept && waiting < 0) return [state, false];
  const taken = named ?? here[0];
  deleteTaken(state, path, kept ? taken?.mark : state.events[waiting]?.mark, files[0]);
  const events = waiting < 0 ? state.events : state.events.filter((_, index) => index !== waiting);
  if (users && !kept) return [{ ...state, events }, true];
  const left = here.filter((k) => k !== taken);
  const keptMarks = marks.filter((k) => k !== taken);
  const marked =
    state.keptMarks === undefined ? { ...state, events } : { ...state, events, keptMarks };
  // Another delete of the user's kept there is about another file, and stays.
  if (kept && left.length > 0) return [marked, true];
  return [
    { ...withKeptSpares(marked, path, []), kept: state.kept.filter((p) => p !== path) },
    true,
  ];
}

/** Whether a delete event's stamp names one of `files`' local files: null when the map does not say. */
function stampNames(
  state: DeviceState,
  mark: EventMark | undefined,
  files: readonly Binding[],
): boolean | null {
  const local = stampedLocal(state, mark);
  if (local === null || files.some((b) => b.local === undefined || b.local === null)) return null;
  return files.some((b) => b.local === local);
}

/** The files a step of the device's own is moving from `path`: live bindings with pending values. */
function movingFrom(state: DeviceState, path: VaultPath): Binding[] {
  return bindingsNaming(state.store?.bindings ?? [], path).filter(
    (b) => isLive(b) && b.pending !== null,
  );
}

/**
 * FR-144, INV-3 (delete audit, case R3): the index of the first waiting delete event at `path`
 * that can be the user's delete of the file a step of the device's own is moving from that path
 * (the live binding there with pending values) and found gone, or -1. The event's stamp says whose
 * delete it is (data-model 3.11). Where the map does not say, a delete event carries only its path, so
 * two things say it is about another file, and neither compares content:
 *
 * - An earlier waiting rename of the user's took the file away from the path, itself or with a
 *   folder holding it, and no later rename brought a file onto the path again. The file left by
 *   that rename, and the delete removed a file that came to the path afterwards. A rename that
 *   may be the echo of a move this device applied itself (`ownMoveAlong`) says nothing of the user.
 * - The event is marked as sparing the moving file (`PendingEvent.spares`): the device put the
 *   file at the path after the event had reached the core.
 *
 * Such an event stays in the list, and the waiting events are recorded in the order the user made
 * them: the rename as the file's move, the delete under its own check.
 */
function waitingDeleteOfMoved(state: DeviceState, path: VaultPath): number {
  const { paths } = state.settings;
  const holds = (folder: VaultPath): boolean => folder === path || paths.isAncestor(folder, path);
  const moving = movingFrom(state, path);
  let left = false;
  for (let index = 0; index < state.events.length; index++) {
    const event = state.events[index] as PendingEvent;
    if (event.kind === "rename") {
      if (holds(event.toPath)) left = false;
      else if (holds(event.path) && !(event.except ?? []).includes(path)) {
        left = left || ownMoveAlong(state, event.path, event.toPath) === null;
      }
      continue;
    }
    if (event.kind !== "delete" || event.path !== path || event.own === true) continue;
    if (event.spares?.some((file) => moving.some((b) => b.fileId === file)) === true) continue;
    const named = stampNames(state, event.mark, moving);
    if (named === true) return index;
    if (named === false || left) continue;
    return index;
  }
  return -1;
}

/**
 * Decision AV (2026-11-26): a pulled delete ended the binding of `file`, so the file is gone on
 * the server. Its own blocked items (`targetPath` null) and the refused queued operations behind
 * them end with it: a refused move of a file that no longer exists asks for nothing. Another file's
 * item at the same path stays (decision AG), and so does a rule 2a item (`targetPath` set), which
 * withholds nothing. Returns the paths the items stood at: content saved there while they stood was
 * not recorded, so the caller reads them again.
 */
export function clearRefusalsOfDeletedFile(draft: Draft, file: FileId): VaultPath[] {
  const cleared: VaultPath[] = [];
  const operations = new Set<QueueItem["operationId"]>();
  for (const item of blockedOf(draft.blocked(), file)) {
    if (item.targetPath !== null) continue;
    draft.removeBlocked(item);
    cleared.push(item.path);
    if (item.operationId !== null) operations.add(item.operationId);
  }
  if (cleared.length === 0) return cleared;
  for (const item of rowsBy(draft.queue(), QUEUE, "member", fileKey(file))) {
    if (item.status !== "blocked") continue;
    if (item.kind !== "move" && item.kind !== "folder-move") continue;
    if (item.target.kind !== "members") continue;
    if (item.target.members.some((m) => m.target.kind === "file" && m.target.file === file)) {
      operations.add(item.operationId);
    }
  }
  endRefusedOperations(draft, operations, [file]);
  return cleared;
}
