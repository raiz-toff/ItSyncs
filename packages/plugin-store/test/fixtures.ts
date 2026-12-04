/** Records of every kind, with the fields an old store lacks left out where the port allows it. */
import {
  type Binding,
  type BlockedItem,
  blockedKey,
  type CanonicalKey,
  type ContentHash,
  type DeviceSyncState,
  type DeviceTransaction,
  epochIdFromBytes,
  type FileId,
  fileIdFromBytes,
  type HeldItem,
  type LocalExclusion,
  type LocalId,
  type MissingItem,
  type OperationId,
  operationIdFromBytes,
  type QueueItem,
  type RevisionRef,
  revisionIdFromBytes,
  type SafeCount,
  toByteSize,
  toCounter,
  toSafeCount,
  toSeq,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { pathKey } from "@obsidockd/sync-rules";
import { hashOf } from "./support.js";

export function idBytes(kind: number, n: number): Uint8Array {
  const bytes = new Uint8Array(16).fill(kind);
  for (let i = 0; i < 4; i++) bytes[i] = (n >> (8 * i)) & 255;
  return bytes;
}

export const STAMP = new Uint8Array(16).fill(1);
export const OTHER_STAMP = new Uint8Array(16).fill(2);
export const EPOCH = epochIdFromBytes(new Uint8Array(16).fill(7));
export const BIG = 9007199254740993n;
export const fileId = (n: number): FileId => fileIdFromBytes(idBytes(1, n));
export const operationId = (n: number): OperationId => operationIdFromBytes(idBytes(2, n));
export const path = (n: number): VaultPath => `Ordner ${n % 40}/Notiz ä ${n}.md` as VaultPath;
export const hash = (n: number): ContentHash =>
  hashOf(Uint8Array.of(n & 255, (n >> 8) & 255, (n >> 16) & 255));
export const ref = (n: number): RevisionRef => ({
  revision: revisionIdFromBytes(idBytes(3, n)),
  epoch: EPOCH,
});

export function state(counter: bigint, stamp: Uint8Array = STAMP): DeviceSyncState {
  return {
    storeStamp: stamp,
    epoch: null,
    lineage: null,
    counter: toCounter(counter),
    cursor: null,
    seen: null,
    outstanding: null,
    lastPull: { atHead: false, epoch: EPOCH },
    firstPullPending: false,
    coldStart: null,
  };
}

export function binding(n: number, seq: bigint = BIG): Binding {
  return {
    fileId: fileId(n),
    path: path(n),
    canonicalKey: pathKey(path(n)) as CanonicalKey,
    base: ref(n),
    baseHash: hash(n),
    heldContentSeq: toSeq(seq),
    lastAck: { revisionId: ref(n).revision, seq: toSeq(seq) },
    appliedSeq: toSeq(seq),
    needsCurrent: false,
    pending: null,
  };
}

/** A binding with every optional field. */
export function fullBinding(n: number): Binding {
  return {
    ...binding(n),
    tombstone: false,
    leftover: { path: path(n + 1), contentHash: hash(n + 1), after: toSeq(BIG + 5n) },
    localPathOnly: true,
    localOrder: toSafeCount(4),
    local: 17 as LocalId,
    deleteSeenAt: toSeq(BIG + 6n),
  };
}

export function queueItem(n: number, position = n): QueueItem {
  return {
    operationId: operationId(n),
    position: toSafeCount(position),
    kind: "edit",
    status: "recorded",
    target: { kind: "file", file: fileId(n) },
    base: ref(n),
    contentHash: hash(n),
    deviceVersionHash: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: toSafeCount(0),
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
}

/** A queued create with every mark a create can carry. */
export function markedCreate(n: number): QueueItem {
  return {
    ...queueItem(n),
    kind: "create",
    target: { kind: "path", path: path(n) },
    base: null,
    contentSize: toByteSize(3),
    deviceVersionSize: null,
    versionBase: null,
    foundAbsent: true,
    local: 18 as LocalId,
    lastPath: null,
  };
}

export const blocked = (n: number, file: FileId | null = fileId(n)): BlockedItem => ({
  path: path(n),
  reason: "path-collision",
  fileId: file,
  operationId: null,
  contentHash: hash(n),
  targetPath: null,
});
export const held = (n: number): HeldItem => ({
  path: path(n),
  contentHash: hash(n),
  fileId: null,
  epoch: EPOCH,
});
export const missing = (n: number): MissingItem => ({
  fileId: fileId(n),
  path: path(n),
  holdId: null,
});
export const exclusion = (n: number): LocalExclusion => ({
  fileId: fileId(n),
  path: path(n),
  kind: "excluded",
  pulled: { base: ref(n), baseHash: hash(n) },
});

/** Without `fileId`, as a store written before the field existed has it. */
export function oldIntent(n: number): VaultIntent {
  return {
    intentId: toSafeCount(n),
    action: "write",
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    path: path(n),
    toPath: null,
    contentHash: hash(n),
    expectedSource: "absent",
    expectedTarget: hash(n),
  };
}

export const intent = (n: number): VaultIntent => ({ ...oldIntent(n), fileId: fileId(n) });

/** Fills every table. */
export const FILL: DeviceTransaction = {
  state: state(1n),
  putBindings: [binding(1), fullBinding(2), binding(3)],
  putQueue: [queueItem(1, 5), markedCreate(2)],
  putBlocked: [blocked(1), blocked(1, null)],
  putHeld: [held(1)],
  putMissing: [missing(1)],
  putExclusions: [exclusion(1)],
  putIntents: [oldIntent(9), intent(10), intent(100)],
};

/** Changes every table and removes from each one. */
export function change(staged: ContentHash): DeviceTransaction {
  return {
    state: state(2n),
    putBindings: [binding(1, 4n), binding(4)],
    removeBindings: [fileId(2)],
    putQueue: [queueItem(3)],
    removeQueue: [operationId(1)],
    dropStaged: [staged],
    putBlocked: [blocked(2)],
    removeBlocked: [blockedKey(blocked(1))],
    putHeld: [held(2)],
    removeHeld: [path(1)],
    putMissing: [missing(2)],
    removeMissing: [fileId(1)],
    putExclusions: [exclusion(2)],
    removeExclusions: [fileId(1)],
    putIntents: [intent(11)],
    removeIntents: [toSafeCount(9) as SafeCount],
  };
}
