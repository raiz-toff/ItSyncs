/** How each table of the mirror is looked up (`row-index.ts`). */
import {
  type Binding,
  type BlockedItem,
  blockedKey,
  type DeviceStoreSnapshot,
  type FileId,
  type HeldItem,
  type LocalExclusion,
  type LocalId,
  type MissingItem,
  type OperationId,
  type QueueItem,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { keyOfRef, keysOf, refsOf } from "./queue/base-resolution.js";
import { rowOf, rowsBy, type TableSpec } from "./row-index.js";

type Staged = DeviceStoreSnapshot["staged"][number];

export const BINDINGS: TableSpec<
  Binding,
  "path" | "key" | "local",
  "needsCurrent" | "ordered" | "leftover" | "tombstone" | "acknowledged" | "pending"
> = {
  id: (b) => b.fileId,
  groups: {
    path: (b) => [b.path],
    key: (b) => [b.canonicalKey],
    local: (b) => (b.local === undefined || b.local === null ? [] : [b.local]),
  },
  flags: {
    needsCurrent: (b) => b.needsCurrent,
    ordered: (b) => b.localOrder !== undefined,
    leftover: (b) => b.leftover !== undefined,
    tombstone: (b) => b.tombstone === true,
    /** An acknowledged operation whose entry is not applied. */
    acknowledged: (b) => b.lastAck !== null && b.lastAck.seq > b.appliedSeq,
    pending: (b) => b.pending !== null,
  },
};

/** The queue, in record order. */
export const QUEUE: TableSpec<
  QueueItem,
  "key" | "member" | "referring" | "createdAt" | "movedOnto" | "content" | "local",
  | "unblocked"
  | "unsent"
  | "deferred"
  | "resolving"
  | "refusedCreate"
  | "delete"
  | "absent"
  | "reconciling"
> = {
  id: (q) => q.operationId,
  groups: {
    key: (q) => keysOf(q),
    member: (q) =>
      q.target.kind === "members" ? q.target.members.map((m) => keyOfRef(m.target)) : [],
    referring: (q) => refsOf(q).flatMap((ref) => (ref.kind === "queued" ? [ref.operationId] : [])),
    createdAt: (q) => (q.kind === "create" && q.target.kind === "path" ? [q.target.path] : []),
    /** Where a move puts the file of a queued create. */
    movedOnto: (q) =>
      q.target.kind === "members"
        ? q.target.members.flatMap((m) => (m.target.kind === "queued" ? [m.toPath] : []))
        : [],
    content: (q) => [q.contentHash, q.deviceVersionHash].filter((hash) => hash !== null),
    local: (q) => (q.local === undefined ? [] : [q.local]),
  },
  flags: {
    unblocked: (q) => q.status !== "blocked",
    /** Recorded, frozen, or sent with no answer yet. */
    unsent: (q) => q.status === "recorded" || q.status === "frozen" || q.status === "sent",
    deferred: (q) => q.status === "deferred",
    resolving: (q) => q.status === "resolving",
    refusedCreate: (q) => q.kind === "create" && q.status === "blocked",
    delete: (q) => q.kind === "delete",
    absent: (q) => q.foundAbsent === true,
    reconciling: (q) => q.status === "reconciling",
  },
  order: (a, b) =>
    a.position - b.position ||
    (a.operationId < b.operationId ? -1 : a.operationId === b.operationId ? 0 : 1),
};

export const MISSING: TableSpec<MissingItem, "path", never> = {
  id: (m) => m.fileId,
  groups: { path: (m) => [m.path] },
  flags: {},
};

export const BLOCKED: TableSpec<BlockedItem, "file" | "operation" | "path", never> = {
  id: (b) => blockedKey(b),
  groups: {
    file: (b) => (b.fileId === null ? [] : [b.fileId]),
    operation: (b) => (b.operationId === null ? [] : [b.operationId]),
    path: (b) => [b.path],
  },
  flags: {},
};

export const EXCLUSIONS: TableSpec<LocalExclusion, "path", never> = {
  id: (e) => e.fileId,
  groups: { path: (e) => [e.path] },
  flags: {},
};

export const HELD: TableSpec<HeldItem, never, never> = {
  id: (h) => h.path,
  groups: {},
  flags: {},
};

export const STAGED: TableSpec<Staged, never, never> = {
  id: (s) => s.contentHash,
  groups: {},
  flags: {},
};

export const INTENTS: TableSpec<VaultIntent, never, never> = {
  id: (i) => i.intentId,
  groups: {},
  flags: {},
  order: (a, b) => a.intentId - b.intentId,
};

// Looking a row up by what it is of, or where it is.

export function bindingOfFile(bindings: readonly Binding[], file: FileId): Binding | undefined {
  return rowOf(bindings, BINDINGS, file) ?? undefined;
}

/** The bindings that name `path`, tombstones too. */
export function bindingsNaming(bindings: readonly Binding[], path: VaultPath): readonly Binding[] {
  return rowsBy(bindings, BINDINGS, "path", path);
}

export function bindingsAtKey(
  bindings: readonly Binding[],
  key: Binding["canonicalKey"],
): readonly Binding[] {
  return rowsBy(bindings, BINDINGS, "key", key);
}

export function bindingsOfLocal(bindings: readonly Binding[], local: LocalId): readonly Binding[] {
  return rowsBy(bindings, BINDINGS, "local", local);
}

/** The queued creates made from this local file. */
export function itemsOfLocal(queue: readonly QueueItem[], local: LocalId): readonly QueueItem[] {
  return rowsBy(queue, QUEUE, "local", local);
}

export function queuedItem(queue: readonly QueueItem[], id: OperationId): QueueItem | undefined {
  return rowOf(queue, QUEUE, id) ?? undefined;
}

export function missingOf(missing: readonly MissingItem[], file: FileId): MissingItem | undefined {
  return rowOf(missing, MISSING, file) ?? undefined;
}

export function hasMissingItem(missing: readonly MissingItem[], file: FileId): boolean {
  return rowOf(missing, MISSING, file) !== null;
}

export function blockedOf(blocked: readonly BlockedItem[], file: FileId): readonly BlockedItem[] {
  return rowsBy(blocked, BLOCKED, "file", file);
}

export function exclusionOf(
  exclusions: readonly LocalExclusion[],
  file: FileId,
): LocalExclusion | undefined {
  return rowOf(exclusions, EXCLUSIONS, file) ?? undefined;
}

export function exclusionsAt(
  exclusions: readonly LocalExclusion[],
  path: VaultPath,
): readonly LocalExclusion[] {
  return rowsBy(exclusions, EXCLUSIONS, "path", path);
}

export function heldAt(held: readonly HeldItem[], path: VaultPath): HeldItem | undefined {
  return rowOf(held, HELD, path) ?? undefined;
}
