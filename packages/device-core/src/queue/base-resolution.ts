/**
 * Queue ordering and base resolution (FR-026, FR-143).
 *
 * Operations on one file are sent in record order with at most one in flight. A queued operation
 * can refer to an earlier queued create until that create's outcome supplies the file ID (SP-037),
 * so "one file" is keyed by the root of that reference: a file ID, or the operation ID of the
 * queued create the file came from.
 */
import type {
  Binding,
  BlockedItem,
  ContentHash,
  FileId,
  JournalPosition,
  OperationId,
  QueueFileRef,
  QueueItem,
  QueueMember,
  RevisionRef,
  VaultPath,
} from "@obsidockd/protocol";
import { countThat, rowsBy, rowsThat } from "../row-index.js";
import { BINDINGS, BLOCKED, QUEUE, queuedItem } from "../tables.js";

/** `file:<id>` for a file the server knows, `op:<id>` for the queued create a file came from. */
export type FileKey = string;

export function fileKey(file: FileId): FileKey {
  return `file:${file}`;
}

export function createKey(operationId: OperationId): FileKey {
  return `op:${operationId}`;
}

export const CONTENT_KINDS: readonly QueueItem["kind"][] = [
  "create",
  "edit",
  "merge",
  "conflict-copy",
];

/** The kinds whose base FR-026 resolves by content hash. */
const HASH_RESOLVED: readonly QueueItem["kind"][] = ["edit", "merge", "conflict-copy", "delete"];

/** The file references an item names. A create names none: it is the root of its own key. */
export function refsOf(item: QueueItem): QueueFileRef[] {
  const target = item.target;
  switch (target.kind) {
    case "file":
    case "queued":
      return [target];
    case "members":
      return target.members.map((member) => member.target);
    case "path":
      return [];
    default:
      return target satisfies never;
  }
}

export function keyOfRef(ref: QueueFileRef): FileKey {
  return ref.kind === "file" ? fileKey(ref.file) : createKey(ref.operationId);
}

/** Every file an item is an operation on. A folder move counts on every member (FR-026). */
export function keysOf(item: QueueItem): FileKey[] {
  if (item.kind === "create" || item.target.kind === "path") return [createKey(item.operationId)];
  return refsOf(item).map(keyOfRef);
}

export function itemsOnKey(queue: readonly QueueItem[], key: FileKey): readonly QueueItem[] {
  return rowsBy(queue, QUEUE, "key", key);
}

/** The items on any of `keys`, in record order. */
export function itemsOnKeys(
  queue: readonly QueueItem[],
  keys: readonly FileKey[],
): readonly QueueItem[] {
  const found = new Set(keys.flatMap((key) => itemsOnKey(queue, key)));
  return [...found].sort(QUEUE.order);
}

/** True when no member or target still waits for a queued create's outcome. */
export function isResolved(item: QueueItem): boolean {
  return refsOf(item).every((ref) => ref.kind === "file");
}

/** Where the file of a queued create is now, after the queued moves recorded after it. */
export function localPathOfCreate(
  queue: readonly QueueItem[],
  create: QueueItem,
): VaultPath | null {
  if (create.target.kind !== "path") return null;
  let path = create.target.path;
  const key = createKey(create.operationId);
  for (const item of rowsBy(queue, QUEUE, "member", key)) {
    if (item.position <= create.position) continue;
    if (item.target.kind !== "members") continue;
    for (const member of item.target.members) {
      if (keyOfRef(member.target) === key) path = member.toPath;
    }
  }
  return path;
}

/**
 * The queued creates whose files, after their queued moves, are at `path`, in record order. Blocked
 * creates are left out.
 */
export function queuedCreatesAt(
  queue: readonly QueueItem[],
  path: VaultPath,
): readonly QueueItem[] {
  const found = new Set(rowsBy(queue, QUEUE, "createdAt", path));
  for (const item of rowsBy(queue, QUEUE, "movedOnto", path)) {
    for (const { target } of item.target.kind === "members" ? item.target.members : []) {
      const create = target.kind === "queued" ? queuedItem(queue, target.operationId) : undefined;
      if (create !== undefined) found.add(create);
    }
  }
  return [...found]
    .filter(
      (item) =>
        item.kind === "create" &&
        item.status !== "blocked" &&
        localPathOfCreate(queue, item) === path,
    )
    .sort(QUEUE.order);
}

/** A queued create whose file, after its queued moves, is at `path`. Blocked creates are left out. */
export function queuedCreateAt(queue: readonly QueueItem[], path: VaultPath): QueueItem | null {
  return queuedCreatesAt(queue, path)[0] ?? null;
}

/**
 * Where the file of a create the server refused is now. Its blocked item records the path, because
 * a refused create's file leaves the folder moves recorded after it (FR-044). Without a blocked
 * item, its queued moves say where it is.
 */
export function refusedCreatePath(
  queue: readonly QueueItem[],
  blocked: readonly BlockedItem[],
  create: QueueItem,
): VaultPath | null {
  const [item] = rowsBy(blocked, BLOCKED, "operation", create.operationId);
  return item !== undefined ? item.path : localPathOfCreate(queue, create);
}

/** The creates the server refused (FR-044), each with where its local file is now. */
export function refusedCreates(
  queue: readonly QueueItem[],
  blocked: readonly BlockedItem[],
): { readonly create: QueueItem; readonly path: VaultPath }[] {
  const out: { create: QueueItem; path: VaultPath }[] = [];
  for (const item of rowsThat(queue, QUEUE, "refusedCreate")) {
    const path = refusedCreatePath(queue, blocked, item);
    if (path !== null) out.push({ create: item, path });
  }
  return out;
}

/** A create the server refused (FR-044) whose local file is at `path`. */
export function blockedCreateAt(
  queue: readonly QueueItem[],
  blocked: readonly BlockedItem[],
  path: VaultPath,
): QueueItem | null {
  return refusedCreates(queue, blocked).find((r) => r.path === path)?.create ?? null;
}

/**
 * The content a queued operation leaves in the local file. A merge's merged content exists only on
 * the server until it is fetched: the local file still holds the device version (FR-029).
 */
export function localContentOf(item: QueueItem): ContentHash | null {
  return item.kind === "merge" ? item.deviceVersionHash : item.contentHash;
}

/**
 * The last content this device recorded for a file: the newest queued content, or the binding's
 * base hash when nothing is queued. A change is recorded only when the file differs from it.
 */
export function latestLocalHash(
  queue: readonly QueueItem[],
  key: FileKey,
  binding: Binding | null,
): ContentHash | null {
  let latest: ContentHash | null = binding?.baseHash ?? null;
  for (const item of itemsOnKey(queue, key)) {
    const local = CONTENT_KINDS.includes(item.kind) ? localContentOf(item) : null;
    if (local !== null) latest = local;
  }
  return latest;
}

/**
 * The content the local file of a bound file last held as far as this device knows: the newest
 * queued content (`latestLocalHash`), unless the device itself wrote the file since those
 * operations were recorded (seed 132). `baseHash` changes only when the device holds that content
 * (FR-052): by an acknowledgement, which leaves it equal to what the next queued operation was
 * derived from, or by the device's own write. So when content is queued for the file and none of
 * it was derived from `baseHash` or equals it, the queue is older than the binding's content: the
 * device wrote `baseHash` over a file whose queued change it could not find locally (FR-119), and
 * those bytes are its own, not a change to record. A change the user makes after the write is
 * recorded as derived from `baseHash`, so from then on the queue is the newest again.
 */
export function heldLocalHash(
  queue: readonly QueueItem[],
  key: FileKey,
  binding: Binding,
): ContentHash | null {
  const contents = itemsOnKey(queue, key).filter(
    (item) => CONTENT_KINDS.includes(item.kind) && localContentOf(item) !== null,
  );
  const wroteSince =
    contents.length > 0 &&
    !contents.some(
      (item) =>
        item.derivedFromHash === binding.baseHash || localContentOf(item) === binding.baseHash,
    );
  return wroteSince ? binding.baseHash : latestLocalHash(queue, key, binding);
}

/** The newest queued operation on a file, if any. */
export function lastItemOn(queue: readonly QueueItem[], key: FileKey): QueueItem | null {
  const items = itemsOnKey(queue, key);
  return items.length === 0 ? null : (items[items.length - 1] as QueueItem);
}

export interface SendOptions {
  /** A retry timer fired or an upload finished, so deferred items may go again. */
  readonly deferredDue: boolean;
  /** Restrict the batch to these operations, as a retry after a restart does (FR-043). */
  readonly only?: ReadonlySet<OperationId>;
  /** Content still to be uploaded: an item waiting for it is retried only after the upload. */
  readonly uploads?: readonly ContentHash[];
  /**
   * Files whose own acknowledged move's entry is not applied yet: an item recorded on one of them
   * waits, because only that entry can give it the move's revision as base (FR-026).
   */
  readonly awaitingOwnMove?: ReadonlySet<FileKey>;
  /**
   * Paths the server has a bound file at while a local file the device keeps occupies them (rule 2a
   * items, `BlockedItem.targetPath`), with the files waiting for each path.
   */
  readonly arriving?: ReadonlyMap<VaultPath, ReadonlySet<FileKey>>;
  /** The content each of those files is bound with, which the server's file there may hold. */
  readonly arrivingHolds?: ReadonlyMap<FileKey, ContentHash>;
  /** Where the bound files with a queued delete are, by file. */
  readonly deletedAt?: ReadonlyMap<FileKey, VaultPath>;
}

/**
 * The operations to send now, in record order, at most one in flight per file (FR-026). An item
 * waits while an earlier item on any of its files is unresolved. A refused (blocked) item does not
 * hold back later items, because it is not in flight and a later fix is a new operation (FR-044).
 *
 * A create also waits while an earlier move that takes another file away from the create's path is
 * not sent in this batch before it, when the create carries content queued on that other file
 * (FR-026, Table C; seed 654). The user moved that file away before putting the new file there.
 * Sent first, the create would find the other file still at the path on the server with the same
 * content and could be answered `already-present` with it, binding two local files to one server
 * file. The hashes say only what the server may hold at the path; whose the new file is stays as
 * recording decided it. A create with other content is answered on its own and is not held.
 *
 * For the same reason a create waits while the server has another bound file at the create's path
 * (a rule 2a item names that path as the file's), an earlier operation on that file is not
 * acknowledged yet, and the create carries content queued on that file (seed 95). There the server
 * moved the file onto the path. Answered `already-present` with it, the create would bind its local
 * file to that server file while the queued operation still carries what another local file holds.
 * An operation recorded on that file after the create does so as well, once the file's earlier ones
 * are acknowledged: while the file is bound with the create's content, the create waits behind it
 * (seed 5609). Such an operation is the file's own next one and names no other file, so it never
 * waits for the create itself.
 *
 * The same holds for an earlier delete that is not sent in this batch before the create: the file it
 * deletes still stands at the create's path on the server, or its own create will put it there
 * first, so a create there carrying content queued on that file waits behind the delete (seed 3004).
 * Answered `already-present` with the file, the create would bind the user's new file to a server
 * file the queued delete then deletes.
 */
export function sendableItems(queue: readonly QueueItem[], options: SendOptions): QueueItem[] {
  return [...eachSendable(queue, options)];
}

/** The items of `sendableItems` one by one, for a caller that takes only the first. */
export function* eachSendable(
  queue: readonly QueueItem[],
  options: SendOptions,
): Generator<QueueItem> {
  const uploads = new Set(options.uploads ?? []);
  const busy = new Set<FileKey>();
  const contents = new Map<FileKey, Set<ContentHash>>();
  const vacating = new Map<VaultPath, Set<ContentHash>>();
  const standsAt = new Map<FileKey, VaultPath>(options.deletedAt ?? []);
  // Only such an item is eligible (`sendable`).
  const deferred = options.deferredDue ? countThat(queue, QUEUE, "deferred") : 0;
  if (deferred + countThat(queue, QUEUE, "unsent") === 0) return;
  for (const item of queue) {
    if (item.status === "blocked") continue;
    const sent =
      sendable(item, busy, vacating, uploads, options) &&
      !behindArriving(item, queue, busy, contents, options);
    for (const key of keysOf(item)) {
      busy.add(key);
      const held = contents.get(key) ?? new Set<ContentHash>();
      for (const hash of [item.contentHash, item.derivedFromHash]) {
        if (hash !== null) held.add(hash);
      }
      contents.set(key, held);
      if (item.target.kind === "path") standsAt.set(key, item.target.path);
    }
    if (item.target.kind === "members") {
      for (const member of item.target.members) {
        standsAt.set(keyOfRef(member.target), member.toPath);
      }
    }
    if (sent) yield item;
    else if (item.target.kind === "members") {
      for (const member of item.target.members) {
        if (member.derivedFromPath === null) continue;
        const left = vacating.get(member.derivedFromPath) ?? new Set<ContentHash>();
        for (const hash of contents.get(keyOfRef(member.target)) ?? []) left.add(hash);
        vacating.set(member.derivedFromPath, left);
      }
    } else if (item.kind === "delete") {
      for (const key of keysOf(item)) {
        const at = standsAt.get(key);
        if (at === undefined) continue;
        const left = vacating.get(at) ?? new Set<ContentHash>();
        for (const hash of contents.get(key) ?? []) left.add(hash);
        vacating.set(at, left);
      }
    }
  }
}

/**
 * True for a create at a path the server has a bound file at (`SendOptions.arriving`) while an
 * earlier operation on that file is unacknowledged and holds the create's content, or a later one
 * is and the file is bound with that content (`SendOptions.arrivingHolds`).
 */
function behindArriving(
  item: QueueItem,
  queue: readonly QueueItem[],
  busy: ReadonlySet<FileKey>,
  contents: ReadonlyMap<FileKey, ReadonlySet<ContentHash>>,
  options: SendOptions,
): boolean {
  if (item.kind !== "create" || item.target.kind !== "path" || item.contentHash === null) {
    return false;
  }
  for (const key of options.arriving?.get(item.target.path) ?? []) {
    if (busy.has(key)) {
      if (contents.get(key)?.has(item.contentHash) === true) return true;
    } else if (options.arrivingHolds?.get(key) === item.contentHash) {
      const next = queue.find((q) => q.status !== "blocked" && keysOf(q).includes(key));
      if (next !== undefined && keysOf(next).length === 1) return true;
    }
  }
  return false;
}

function sendable(
  item: QueueItem,
  busy: ReadonlySet<FileKey>,
  vacating: ReadonlyMap<VaultPath, ReadonlySet<ContentHash>>,
  uploads: ReadonlySet<ContentHash>,
  options: SendOptions,
): boolean {
  if (keysOf(item).some((key) => busy.has(key))) return false;
  if (
    item.kind === "create" &&
    item.target.kind === "path" &&
    item.contentHash !== null &&
    vacating.get(item.target.path)?.has(item.contentHash) === true
  ) {
    return false;
  }
  if (item.status === "recorded" && keysOf(item).some((key) => options.awaitingOwnMove?.has(key))) {
    return false;
  }
  const awaitingUpload =
    item.status === "deferred" &&
    [item.contentHash, item.deviceVersionHash].some((h) => h !== null && uploads.has(h));
  const eligible =
    item.status === "recorded" ||
    item.status === "frozen" ||
    item.status === "sent" ||
    (item.status === "deferred" && options.deferredDue && !awaitingUpload);
  if (!eligible || !isResolved(item)) return false;
  return options.only === undefined || options.only.has(item.operationId);
}

/**
 * The files whose own acknowledged move has not had its pulled entry applied (FR-026). A move's
 * acknowledgement names its revision but not that revision's content (wire-protocol: `contentHash`
 * is stated for content operations only), so an operation recorded on the file since cannot take
 * that revision as base until the entry states the content (`rebaseOnOwnMove`). Sent first, a
 * delete would name the base held before the move and come back `delete-stale`, and the user's
 * delete would be lost. The acknowledgement records the move as `lastAck` without adopting it as
 * base; the wait ends once an entry of the file at or past it is applied, or once the cursor has
 * passed it in the same epoch, so it never outlasts the pull that brings the entry.
 */
export function filesAwaitingOwnMove(
  bindings: readonly Binding[],
  cursor: JournalPosition | null,
): Set<FileKey> {
  const out = new Set<FileKey>();
  for (const binding of rowsThat(bindings, BINDINGS, "acknowledged")) {
    const ack = binding.lastAck;
    if (binding.tombstone === true || binding.pending !== null || ack === null) continue;
    if (ack.revisionId === binding.base.revision || binding.appliedSeq >= ack.seq) continue;
    if (cursor !== null && (cursor.epoch !== binding.base.epoch || cursor.seq >= ack.seq)) continue;
    out.add(fileKey(binding.fileId));
  }
  return out;
}

/** What an acknowledging outcome established about the file it named. */
export interface AckFacts {
  readonly file: FileId;
  readonly revision: RevisionRef | null;
  /** The content the named revision holds, when the outcome states it. */
  readonly hash: ContentHash | null;
  /** The file's path at the named revision, when the outcome states it. */
  readonly path: VaultPath | null;
  /**
   * A file whose later operations now belong to `file`: after a conflict copy, the local file is
   * the copy, so later edits of the copied content go to the copy file (FR-030).
   */
  readonly from?: FileId;
}

/**
 * The rule that decides a later operation's base (FR-026). An edit, merge, conflict copy or
 * delete takes the outcome's revision only when that revision holds the content it was derived
 * from. A move takes it only when that revision's path is the path the user moved the file from.
 * Otherwise the base the device held before the previous operation stays. Only items never sent
 * may change, because a sent item's fields are frozen (FR-020).
 */
export function resolveSuccessor(
  item: QueueItem,
  previous: OperationId,
  previousKey: FileKey,
  ack: AckFacts,
  movesFollowCopy = true,
): QueueItem {
  if (item.status !== "recorded") return item;
  const retarget = (ref: QueueFileRef): QueueFileRef =>
    (ref.kind === "queued" && ref.operationId === previous) ||
    (ref.kind === "file" && ack.from !== undefined && ref.file === ack.from)
      ? { kind: "file", file: ack.file }
      : ref;
  const onFile = (ref: QueueFileRef): boolean =>
    keyOfRef(ref) === previousKey || (ref.kind === "file" && ref.file === ack.file);
  const target = item.target;
  if (target.kind === "file" || target.kind === "queued") {
    if (!onFile(target)) return item;
    const takesBase =
      HASH_RESOLVED.includes(item.kind) &&
      ack.revision !== null &&
      ack.hash !== null &&
      ack.hash === item.derivedFromHash;
    return { ...item, target: retarget(target), base: takesBase ? ack.revision : item.base };
  }
  if (target.kind === "members") {
    let changed = false;
    const members = target.members.map((member): QueueMember => {
      if (!onFile(member.target)) return member;
      changed = true;
      const takesBase =
        ack.revision !== null && ack.path !== null && ack.path === member.derivedFromPath;
      const target = retarget(member.target);
      // FR-030 (seed 778): its base names a revision of the original, which the copy never had. Sent
      // so, once the move before it was refused, it would be answered `base-unknown`.
      const toCopy =
        movesFollowCopy &&
        ack.revision !== null &&
        member.target.kind === "file" &&
        target.kind === "file" &&
        target.file !== member.target.file;
      return { ...member, target, base: takesBase || toCopy ? ack.revision : member.base };
    });
    if (!changed) return item;
    const single = item.kind === "move" ? (members[0] as QueueMember) : null;
    return {
      ...item,
      target: { kind: "members", members },
      base: single !== null ? single.base : item.base,
    };
  }
  return item;
}

export function sameRevision(a: RevisionRef | null, b: RevisionRef): boolean {
  return a !== null && a.revision === b.revision && a.epoch === b.epoch;
}

/**
 * Whether an item's base is one the device held before its own move: the binding's base, or, in
 * the same epoch, a revision an earlier own move's entry already gave the item while the binding
 * kept its base (rule 3 keeps it while a delete or edit of the file is queued). The entry is applied
 * only while this move is the binding's latest acknowledgement (`isOwnMove`), so no item can name a
 * revision newer than the move: each base is older, and FR-026's content and path tests decide.
 */
function namesHeldBase(base: RevisionRef | null, binding: Binding, move: OwnMove): boolean {
  if (base === null) return false;
  if (sameRevision(base, binding.base)) return true;
  return base.epoch === binding.base.epoch && base.revision !== move.revision.revision;
}

/** The revision the device's own acknowledged move made, as its pulled entry states it. */
export interface OwnMove {
  readonly revision: RevisionRef;
  /** The content the move's revision holds. */
  readonly hash: ContentHash;
  /** The path the move's revision names. */
  readonly path: VaultPath;
}

/**
 * The queued operations on a file that take the revision of the device's own acknowledged move
 * when its entry is applied (FR-026). A move's acknowledgement states no content, so the items
 * recorded on the file while the move was outstanding or before its entry arrived still name the
 * base the binding held before the move. Only items never sent, still naming that base, change:
 * an edit, merge, conflict copy or delete when the move's revision holds exactly the content it was
 * derived from; a move member when the move's revision is at the path the user moved it from and
 * the move left the held content unchanged. Anything else, such as content another device changed
 * before the move committed, keeps its base and comes out stale as before.
 */
export function rebaseOnOwnMove(
  queue: readonly QueueItem[],
  binding: Binding,
  move: OwnMove,
): QueueItem[] {
  const key = fileKey(binding.fileId);
  const unchanged = move.hash === binding.baseHash;
  const changed: QueueItem[] = [];
  for (const item of itemsOnKey(queue, key)) {
    if (item.status !== "recorded") continue;
    const target = item.target;
    if (target.kind === "file") {
      if (!HASH_RESOLVED.includes(item.kind)) continue;
      if (!namesHeldBase(item.base, binding, move) || item.derivedFromHash !== move.hash) continue;
      changed.push({ ...item, base: move.revision });
      continue;
    }
    if (target.kind !== "members" || !unchanged) continue;
    let rebased = false;
    const members = target.members.map((member): QueueMember => {
      if (keyOfRef(member.target) !== key) return member;
      if (!namesHeldBase(member.base, binding, move) || member.derivedFromPath !== move.path) {
        return member;
      }
      rebased = true;
      return { ...member, base: move.revision };
    });
    if (!rebased) continue;
    const single = item.kind === "move" ? (members[0] as QueueMember) : null;
    changed.push({
      ...item,
      target: { kind: "members", members },
      base: single !== null ? single.base : item.base,
    });
  }
  return changed;
}

/**
 * The same for a member of the device's own acknowledged folder move, whose entry alone states each
 * member's revision. An edit keeps the base it was made on: no content changed since.
 */
export function rebaseOnOwnFolderMove(
  queue: readonly QueueItem[],
  binding: Binding,
  move: OwnMove,
): QueueItem[] {
  return rebaseOnOwnMove(queue, binding, move).filter(
    (item) => item.kind === "move" || item.kind === "folder-move" || item.kind === "delete",
  );
}

/** Applies `resolveSuccessor` to every later item on the same file. */
export function resolveSuccessors(
  queue: readonly QueueItem[],
  previous: QueueItem,
  ack: AckFacts,
  movesFollowCopy = true,
): QueueItem[] {
  const previousKeys = keysOf(previous);
  const changed: QueueItem[] = [];
  for (const item of itemsOnKeys(queue, [...previousKeys, fileKey(ack.file)])) {
    if (item.position <= previous.position || item.operationId === previous.operationId) continue;
    let next = item;
    for (const key of previousKeys) {
      next = resolveSuccessor(next, previous.operationId, key, ack, movesFollowCopy);
    }
    if (next !== item) changed.push(next);
  }
  return changed;
}

/**
 * The path the queued moves and folder moves of the files `keys` name last put the file at, or null
 * when none is queued. While the device's own steps leave the file's local file there, the moves
 * still describe it (FR-041, FR-050).
 */
export function lastQueuedMoveTarget(
  queue: readonly QueueItem[],
  keys: readonly FileKey[],
): VaultPath | null {
  let at: VaultPath | null = null;
  for (const item of itemsOnKeys(queue, keys)) {
    if ((item.kind !== "move" && item.kind !== "folder-move") || item.target.kind !== "members") {
      continue;
    }
    for (const member of item.target.members) {
      if (keys.includes(keyOfRef(member.target))) at = member.toPath;
    }
  }
  return at;
}

/** Later items that refer to a queued create by its operation ID. */
export function itemsReferring(
  queue: readonly QueueItem[],
  createId: OperationId,
): readonly QueueItem[] {
  return rowsBy(queue, QUEUE, "referring", createId);
}

/**
 * `item` without the member that names the queued create `createId`, or null when that member was
 * all it named. A folder move left with one member becomes a move of that member, with the
 * member's base and source path (FR-026). The other members keep what they were recorded with.
 */
export function withoutQueuedMember(item: QueueItem, createId: OperationId): QueueItem | null {
  const target = item.target;
  if (target.kind !== "members") return null;
  const members = target.members.filter(
    (member) => !(member.target.kind === "queued" && member.target.operationId === createId),
  );
  if (members.length === 0) return null;
  if (members.length === target.members.length) return item;
  const [only] = members;
  if (members.length === 1 && only !== undefined) {
    return {
      ...item,
      kind: "move",
      target: { kind: "members", members: [only] },
      base: only.base,
      derivedFromPath: only.derivedFromPath,
    };
  }
  return { ...item, target: { kind: "members", members } };
}

/**
 * FR-026 for a move recorded while its file was still a queued create: such a move member has no
 * base, and takes the first revision of the file at the path the user moved it from. A folder
 * move's acknowledgement names one member's revision only (wire-protocol 4.2), so for its other
 * members that revision arrives only in the folder move's pulled entry, which states each member's
 * path and content. Only items never sent and members still without a base change. The revision's
 * content does not matter, as it does not when a single move's answer names the revision
 * (`resolveSuccessor`): a move changes no content, and no older base is left for it to keep. Without
 * this, such a move is never sendable and never refused, everything the user did to the file since
 * waits behind it, and the device never settles.
 */
export function baseUnbasedMoves(
  queue: readonly QueueItem[],
  file: FileId,
  revision: RevisionRef,
  at: VaultPath,
): QueueItem[] {
  const key = fileKey(file);
  const changed: QueueItem[] = [];
  for (const item of itemsOnKey(queue, key)) {
    if (item.status !== "recorded" || item.target.kind !== "members") continue;
    let based = false;
    const members = item.target.members.map((member): QueueMember => {
      if (keyOfRef(member.target) !== key || member.target.kind !== "file") return member;
      if (member.base !== null || member.derivedFromPath !== at) return member;
      based = true;
      return { ...member, base: revision };
    });
    if (!based) continue;
    const single = item.kind === "move" ? (members[0] as QueueMember) : null;
    changed.push({
      ...item,
      target: { kind: "members", members },
      base: single !== null ? single.base : item.base,
    });
  }
  return changed;
}
