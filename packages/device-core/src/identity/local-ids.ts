/**
 * The local IDs the stored rows name (data-model 3.11): which local file holds a bound file's
 * content, and which one a queued create was made from.
 *
 * A link moves in one place, as a commit leaves. A row that comes to hold a local file takes the ID
 * of the row that held it before: a queued create's as it is acknowledged, the original's as its
 * conflict copy is adopted. No waiting event is rewritten for it.
 *
 * The next ID needs no counter in the store. An ID in no row is in nothing durable, so it is enough
 * that a new one is greater than every one in a row and every one given out since the start.
 */
import type {
  Binding,
  DeviceStoreSnapshot,
  DeviceTransaction,
  FileId,
  LocalId,
  QueueItem,
  VaultPath,
} from "@obsidockd/protocol";
import { queueAfter } from "../mirror.js";
import {
  createKey,
  type FileKey,
  fileKey,
  keysOf,
  lastItemOn,
  localPathOfCreate,
} from "../queue/base-resolution.js";
import {
  bindingOfFile,
  bindingsNaming,
  bindingsOfLocal,
  hasMissingItem,
  itemsOfLocal,
  queuedItem,
} from "../tables.js";
import { confirmed, mint, NOTHING_SEEN, place, type Seen } from "./seen-map.js";
import { type Shelf, shelved } from "./shelf.js";

type Rows = Pick<DeviceStoreSnapshot, "bindings" | "queue" | "missing">;
type Queue = Pick<DeviceStoreSnapshot, "queue">;

/** What a local file is to the device's rows. */
export type Link =
  | { readonly kind: "file"; readonly file: FileId }
  | { readonly kind: "queued"; readonly operationId: QueueItem["operationId"] }
  | { readonly kind: "unlinked" };

export function linkOf(rows: Rows, local: LocalId): Link {
  const bindings = bindingsOfLocal(rows.bindings, local).filter((b) => b.tombstone !== true);
  const creates = itemsOfLocal(rows.queue, local).filter((q) => q.kind === "create");
  // A file that left the synced set and came back as a new one is the new one's.
  const binding = bindings.find((b) => !leftRow(rows, b));
  if (binding !== undefined) return { kind: "file", file: binding.fileId };
  const create = creates.find((q) => !leftCreate(rows, q)) ?? creates[0];
  if (create !== undefined && (bindings.length === 0 || !leftCreate(rows, create))) {
    return { kind: "queued", operationId: create.operationId };
  }
  const [old] = bindings;
  return old === undefined ? { kind: "unlinked" } : { kind: "file", file: old.fileId };
}

function sameLink(a: Link, b: Link): boolean {
  if (a.kind === "file") return b.kind === "file" && a.file === b.file;
  return a.kind === "queued" && b.kind === "queued" && a.operationId === b.operationId;
}

/** The file's newest queued operation is a delete: it left the vault, or the synced set. */
function leftRow(rows: Queue, binding: Binding): boolean {
  return lastItemOn(rows.queue, fileKey(binding.fileId))?.kind === "delete";
}

/** The same for a queued create, or one recorded absent. */
function leftCreate(rows: Queue, create: QueueItem): boolean {
  return (
    create.foundAbsent === true ||
    lastItemOn(rows.queue, createKey(create.operationId))?.kind === "delete"
  );
}

/** A binding whose file has, or had, a local file here: not a tombstone, and written once. */
function holds(binding: Binding): boolean {
  if (binding.tombstone === true) return false;
  const fresh = binding.lastAck === null && binding.heldContentSeq === 0n;
  return !(fresh && (binding.needsCurrent || binding.pending !== null));
}

function isLiveCreate(item: QueueItem): boolean {
  return item.kind === "create" && item.status !== "blocked";
}

/** The files whose newest queued operation is a delete. */
function deletedKeys(queue: readonly QueueItem[]): ReadonlySet<FileKey> {
  const deleted = new Set<FileKey>();
  for (const item of queue) {
    for (const key of keysOf(item)) {
      if (item.kind === "delete") deleted.add(key);
      else deleted.delete(key);
    }
  }
  return deleted;
}

export function nextLocal(rows: Rows): number {
  let max = 0;
  for (const b of rows.bindings) max = Math.max(max, b.local ?? 0);
  for (const q of rows.queue) max = Math.max(max, q.local ?? 0);
  return max + 1;
}

/**
 * Where the rows say each local file is, for those that have one standing (rule 30). Of several at
 * one path, `standing` says which the device takes to stand there: a row may still name the path of
 * a file that left it, as a create a reconcile froze once its offer was decided (seed 2760), or a file
 * whose delete the server answered as stale until it is fetched again (seed 2820).
 */
export function seenFromRows(rows: Rows, standing: (path: VaultPath) => Link): Seen {
  const deleted = deletedKeys(rows.queue);
  const missing = new Set(rows.missing.map((m) => m.fileId));
  const there = new Map<VaultPath, { local: LocalId; link: Link }[]>();
  const put = (local: LocalId, path: VaultPath, link: Link): void => {
    there.set(path, [...(there.get(path) ?? []), { local, link }]);
  };
  for (const item of rows.queue) {
    if (!isLiveCreate(item) || item.local === undefined || item.foundAbsent === true) continue;
    if (deleted.has(createKey(item.operationId))) continue;
    const path = localPathOfCreate(rows.queue, item);
    if (path !== null) put(item.local, path, { kind: "queued", operationId: item.operationId });
  }
  for (const b of rows.bindings) {
    if (b.local === undefined || b.local === null || !holds(b)) continue;
    if (missing.has(b.fileId) || deleted.has(fileKey(b.fileId))) continue;
    put(b.local, b.path, { kind: "file", file: b.fileId });
  }
  let seen: Seen = { ...NOTHING_SEEN, next: nextLocal(rows) };
  for (const [path, files] of there) {
    const named = files.length > 1 ? standing(path) : null;
    const [file] =
      named === null ? files : [...files.filter((f) => sameLink(f.link, named)), ...files];
    if (file !== undefined) seen = place(seen, file.local, path);
  }
  return seen;
}

/**
 * The rows of a store that names no local IDs get them once, as it is loaded. Of several files named
 * at one path, `standing` says which one the device takes to stand there; the others have none, but
 * a missing one, whose file may come back (decision F2).
 */
export function mintAtLoad(
  rows: Rows,
  standing: (path: VaultPath) => Link,
): DeviceTransaction | null {
  let next = nextLocal(rows);
  const mintNext = (): LocalId => {
    next += 1;
    return (next - 1) as LocalId;
  };
  const putBindings: Binding[] = [];
  const putQueue: QueueItem[] = [];
  const deleted = deletedKeys(rows.queue);
  const reported = new Map(rows.missing.map((m) => [m.fileId, m] as const));
  const named = new Map<VaultPath, number>();
  const name = (path: VaultPath | null): void => {
    if (path !== null) named.set(path, (named.get(path) ?? 0) + 1);
  };
  for (const b of rows.bindings) if (b.tombstone !== true) name(b.path);
  for (const q of rows.queue) if (q.kind === "create") name(localPathOfCreate(rows.queue, q));
  for (const b of rows.bindings) {
    if (b.local !== undefined) continue;
    const item = reported.get(b.fileId);
    const gone =
      !holds(b) || deleted.has(fileKey(b.fileId)) || (item !== undefined && item.holdId !== null);
    const missing = item !== undefined && item.holdId === null;
    const alone = named.get(b.path) === 1;
    const at = gone || alone ? null : standing(b.path);
    const stands = alone || (at?.kind === "file" && at.file === b.fileId);
    putBindings.push({ ...b, local: !gone && (stands || missing) ? mintNext() : null });
  }
  for (const q of rows.queue) {
    if (!isLiveCreate(q) || q.local !== undefined) continue;
    putQueue.push({ ...q, local: mintNext() });
  }
  if (putBindings.length === 0 && putQueue.length === 0) return null;
  return { putBindings, putQueue };
}

/** Whether a file is called missing once `tx` is stored. */
function missingAfter(
  store: DeviceStoreSnapshot,
  tx: DeviceTransaction,
): (file: FileId) => boolean {
  const removed = new Set(tx.removeMissing ?? []);
  const put = new Set((tx.putMissing ?? []).map((m) => m.fileId));
  return (file) => put.has(file) || (!removed.has(file) && hasMissingItem(store.missing, file));
}

/** What the map knew at a path when the device last asked the vault for what stands there. */
export type ReadAs = Shelf<VaultPath, LocalId | null>;

/**
 * The transaction with the local IDs its rows name, as it leaves. `readAs` says which local file
 * stood at a path when its bytes were read, for a row made from those bytes.
 */
export function withLocals(
  store: DeviceStoreSnapshot,
  tx: DeviceTransaction,
  seen: Seen,
  readAs: ReadAs,
  written: Shelf<FileId, LocalId>,
): readonly [DeviceTransaction, Seen] {
  if (tx.putBindings === undefined && tx.putQueue === undefined) return [tx, seen];
  let next = seen;
  const puts = new Map((tx.putBindings ?? []).map((b) => [b.fileId, b] as const));
  const before = (file: FileId): Binding | undefined => bindingOfFile(store.bindings, file);
  const removed = new Set(tx.removeBindings ?? []);
  const rowAfter = (b: Binding): Binding | undefined =>
    puts.get(b.fileId) ?? (removed.has(b.fileId) ? undefined : b);
  const after = { queue: queueAfter(store, tx) };
  const claimed = new Set<LocalId>();
  const taken = new Map<FileId, LocalId | null>();

  // A row that goes on holding its file keeps the file's ID, wherever the file is now.
  for (const b of puts.values()) {
    const local = before(b.fileId)?.local ?? null;
    if (local === null || !holds(b)) continue;
    taken.set(b.fileId, local);
  }
  const missing = missingAfter(store, tx);
  const claims = (local: LocalId): boolean =>
    bindingsOfLocal(store.bindings, local).some((prior) => {
      // A row that calls its file missing holds none, so a row made of its bytes has it (seed 5839).
      if (missing(prior.fileId)) return false;
      const now = rowAfter(prior);
      return now !== undefined && holds(now) && !leftRow(after, now);
    }) ||
    // A create a reconcile froze is an offer: the file its answer binds takes the ID (rule 44).
    itemsOfLocal(after.queue, local).some(
      (q) => isLiveCreate(q) && q.status !== "reconciling" && !leftCreate(after, q),
    );

  const giveUp = (file: FileId): void => {
    taken.set(file, null);
  };
  /** A row of this commit takes `local`; one that calls that file missing has it no more. */
  const claim = (local: LocalId, by: FileId | null): void => {
    claimed.add(local);
    for (const prior of bindingsOfLocal(store.bindings, local)) {
      if (prior.fileId === by || !missing(prior.fileId)) continue;
      giveUp(prior.fileId);
    }
  };
  const free = (local: LocalId | null | undefined): LocalId | null =>
    local === null || local === undefined || claimed.has(local) || claims(local) ? null : local;

  const sourceOf = (b: Binding): LocalId | null => {
    const own = free(shelved(written, b.fileId));
    if (own !== null) return own;
    // The acknowledged create's, whatever stands at its path now (rule 41).
    const made = free(b.local);
    if (made !== null) return made;
    for (const id of tx.removeQueue ?? []) {
      const item = queuedItem(store.queue, id);
      if (item === undefined) continue;
      if (item.kind === "create" && localPathOfCreate(store.queue, item) === b.path) {
        const local = free(item.local);
        if (local !== null) return local;
      }
      if (item.kind === "conflict-copy" && item.target.kind === "file") {
        // The local file is the copy from now on, and the original's is to be fetched.
        const { file } = item.target;
        const original = bindingOfFile(store.bindings, file);
        if (original?.local != null && original.path === b.path && original.fileId !== b.fileId) {
          giveUp(original.fileId);
          return original.local;
        }
      }
    }
    for (const prior of bindingsNaming(store.bindings, b.path)) {
      if (prior.fileId === b.fileId) continue;
      const now = rowAfter(prior);
      if (now !== undefined && holds(now)) continue;
      const local = free(prior.local);
      if (local !== null) return local;
    }
    const read = shelved(readAs, b.path);
    return free(read === undefined ? next.at.get(b.path) : read);
  };

  // Of two rows made in one commit from one local file, as two creates acknowledged together, the one
  // whose file left is not the file's (`linkOf`; seed 3228): it takes what the others leave.
  const standingFirst = [
    ...(tx.putBindings ?? []).filter((b) => !leftRow(after, b)),
    ...(tx.putBindings ?? []).filter((b) => leftRow(after, b)),
  ];
  for (const b of standingFirst) {
    if (!holds(b)) {
      giveUp(b.fileId);
      continue;
    }
    if (taken.has(b.fileId)) continue;
    let local = sourceOf(b);
    if (local === null) {
      [next, local] = mint(next);
      if (!next.at.has(b.path) && b.pending === null) next = place(next, local, b.path);
    }
    claim(local, b.fileId);
    taken.set(b.fileId, local);
  }

  const putQueue = (tx.putQueue ?? []).map((q) => {
    if (!isLiveCreate(q)) return q;
    const prior = queuedItem(store.queue, q.operationId);
    if (prior !== undefined) return prior.local === undefined ? q : { ...q, local: prior.local };
    const path = localPathOfCreate(after.queue, q);
    const read = path === null ? null : (shelved(readAs, path) ?? next.at.get(path));
    let local = free(read);
    if (local === null) {
      [next, local] = mint(next);
      if (path !== null && !next.at.has(path)) next = place(next, local, path);
    }
    claim(local, null);
    return { ...q, local };
  });
  const putBindings: Binding[] = [];
  for (const b of tx.putBindings ?? [])
    putBindings.push({ ...b, local: taken.get(b.fileId) ?? null });
  // A row this commit took a local file from, and does not put otherwise.
  for (const [file, local] of taken) {
    if (local !== null || puts.has(file)) continue;
    const prior = bindingOfFile(store.bindings, file);
    const b = prior === undefined ? undefined : rowAfter(prior);
    if (b !== undefined) putBindings.push({ ...b, local: null });
  }
  return [
    {
      ...tx,
      ...(tx.putBindings === undefined && putBindings.length === 0 ? {} : { putBindings }),
      ...(tx.putQueue === undefined ? {} : { putQueue }),
    },
    confirmed(next, new Set([...next.suspect].filter((l) => claimed.has(l) || claims(l)))),
  ];
}
