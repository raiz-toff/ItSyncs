/** The row tables: their keys, and the shape a row must have to be taken for one of the table's. */
import {
  type Binding,
  type BlockedItem,
  blockedKey,
  type DecidedOffer,
  type DeviceSyncState,
  type HeldItem,
  type IntentStepRow,
  isCanonicalKey,
  isContentHash,
  isCounter,
  isEpochId,
  isFileId,
  isOperationId,
  isSafeCount,
  isSeq,
  isVaultPath,
  type LocalExclusion,
  type MissingItem,
  type QueueItem,
  type VaultIntent,
} from "@obsidockd/protocol";
import { crc32Text } from "./crc32.js";
import { Damage } from "./errors.js";
import { decodeValue, encodeValue } from "./value-codec.js";

/** An intent without its steps: how many it has, or null when it is no group's. */
export type IntentRow = Omit<VaultIntent, "steps"> & { readonly steps: number | null };

/** A decided offer of the reconcile under way, by its place among them. */
export interface DecidedRow {
  readonly index: number;
  readonly offer: DecidedOffer;
}

export interface RowValues {
  bindings: Binding;
  queue: QueueItem;
  blocked: BlockedItem;
  held: HeldItem;
  missing: MissingItem;
  exclusions: LocalExclusion;
  intents: IntentRow;
  steps: IntentStepRow;
  decided: DecidedRow;
}
export type RowTable = keyof RowValues;

export const ROW_TABLES: readonly RowTable[] = [
  "bindings",
  "queue",
  "blocked",
  "held",
  "missing",
  "exclusions",
  "intents",
  "steps",
  "decided",
];
/** The tables whose rows the digests count. */
export type CountedTable = RowTable | "staged";
export const COUNTED_TABLES: readonly CountedTable[] = [...ROW_TABLES, "staged"];

export const META = "meta";
export const STATE = "state";
export const STAGED = "staged";
/** The bytes of staged content, at `[hash, number]`. */
export const PIECES = "pieces";
export const ALL_STORES: readonly string[] = [META, STATE, ...COUNTED_TABLES, PIECES];

/** The logical stores, each with a stamp record of its own (data-model section 3). */
export const LOGICAL_STORES = [
  "sync-state",
  "bindings",
  "queue",
  "staged",
  "items",
  "intents",
] as const;

type Check = (value: unknown) => boolean;
type Shape = Readonly<Record<string, Check>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Uint8Array);
const isText: Check = (value) => typeof value === "string";
const isFlag: Check = (value) => typeof value === "boolean";
const orNull =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const list =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const isExpected: Check = (value) => value === "absent" || isContentHash(value);
/** A kind, status or reason is checked as text only, so a core can add one without a new schema. */
const isCode = isText;

const STATE_SHAPE: Shape = {
  storeStamp: (value) => value instanceof Uint8Array && value.length === 16,
  epoch: orNull(isRecord),
  lineage: orNull(isRecord),
  counter: isCounter,
  cursor: orNull(isRecord),
  seen: orNull(isRecord),
  outstanding: orNull(isRecord),
  lastPull: orNull(isRecord),
  firstPullPending: isFlag,
  coldStart: orNull(isRecord),
  offeredCopies: optional(list(isRecord)),
  excludedCopies: optional(list(isRecord)),
};

const SHAPES: { readonly [Name in RowTable]: Shape } = {
  bindings: {
    fileId: isFileId,
    path: isVaultPath,
    canonicalKey: isCanonicalKey,
    base: isRecord,
    baseHash: isContentHash,
    heldContentSeq: isSeq,
    lastAck: orNull(isRecord),
    appliedSeq: isSeq,
    needsCurrent: isFlag,
    pending: orNull(isRecord),
    tombstone: optional(isFlag),
    leftover: optional(isRecord),
    localPathOnly: optional(isFlag),
    localOrder: optional(isSafeCount),
    local: optional(orNull((value) => typeof value === "number")),
    deleteSeenAt: optional(isSeq),
    unproven: optional((value) => value === true),
  },
  queue: {
    operationId: isOperationId,
    position: isSafeCount,
    kind: isCode,
    status: isCode,
    target: isRecord,
    base: orNull(isRecord),
    contentHash: orNull(isContentHash),
    contentSize: optional(orNull(isSafeCount)),
    deviceVersionHash: orNull(isContentHash),
    deviceVersionSize: optional(orNull(isSafeCount)),
    versionBase: optional(orNull(isRecord)),
    derivedFromHash: orNull(isContentHash),
    derivedFromPath: orNull(isVaultPath),
    staleRounds: isSafeCount,
    movedOutOfSyncedSet: isFlag,
    fromQueuedOperation: isFlag,
    foundAbsent: optional(isFlag),
    local: optional((value) => typeof value === "number"),
    lastPath: optional(orNull(isVaultPath)),
  },
  blocked: {
    path: isVaultPath,
    reason: isCode,
    fileId: orNull(isFileId),
    operationId: orNull(isOperationId),
    contentHash: orNull(isContentHash),
    targetPath: optional(orNull(isVaultPath)),
  },
  held: {
    path: isVaultPath,
    contentHash: isContentHash,
    fileId: orNull(isFileId),
    epoch: isEpochId,
  },
  missing: { fileId: isFileId, path: isVaultPath, holdId: orNull(isText) },
  exclusions: {
    fileId: isFileId,
    path: isVaultPath,
    kind: isCode,
    pulled: optional(isRecord),
  },
  intents: {
    intentId: isSafeCount,
    action: isCode,
    started: isFlag,
    awaitingCopy: isFlag,
    waiting: isFlag,
    steps: orNull(isSafeCount),
    nextStep: isSafeCount,
    fileId: optional(orNull(isFileId)),
    path: isVaultPath,
    toPath: orNull(isVaultPath),
    contentHash: orNull(isContentHash),
    expectedSource: isExpected,
    expectedTarget: isExpected,
  },
  steps: { intentId: isSafeCount, index: isSafeCount, step: isRecord },
  decided: { index: isSafeCount, offer: isRecord },
};

/** An intent as the port has it, and as schema 2 held it: with its steps inside. */
const WHOLE_INTENT: Shape = { ...SHAPES.intents, steps: orNull(list(isRecord)) };

/** The first field that is not what the port says, or null. Fields the port has no name for pass. */
function wrongField(shape: Shape, value: unknown): string | null {
  if (!isRecord(value)) return "the whole value";
  for (const [field, check] of Object.entries(shape)) {
    if (!check(value[field])) return field;
  }
  return null;
}

const KEYS: { readonly [Name in RowTable]: (value: RowValues[Name]) => string | number } = {
  bindings: (value) => value.fileId,
  queue: (value) => value.operationId,
  blocked: (value) => blockedKey(value),
  held: (value) => value.path,
  missing: (value) => value.fileId,
  exclusions: (value) => value.fileId,
  intents: (value) => value.intentId,
  steps: (value) => stepKey(value.intentId, value.index),
  decided: (value) => value.index,
};

export function stepKey(intentId: number, index: number): string {
  return `${keyText(intentId)}/${keyText(index)}`;
}

/** An intent's number as a key, which must sort as the number does. */
function keyText(key: string | number): string {
  return typeof key === "number" ? `${key}`.padStart(16, "0") : key;
}

export function rowKey<Name extends RowTable>(table: Name, value: RowValues[Name]): string {
  return keyText(KEYS[table](value));
}

/** The key a transaction's remove names. */
export function removeKey(key: string | number): string {
  return keyText(key);
}

/** A row as IndexedDB holds it. `sum` covers the store's stamp, the table, the key and the data. */
export interface StoredRow {
  readonly key: string;
  readonly data: string;
  readonly sum: number;
}

export function rowSum(stamp: string, table: string, key: string, data: string): number {
  return crc32Text(`${stamp}\u0000${table}\u0000${key}\u0000${data}`);
}

export function storedRow(stamp: string, table: string, key: string, data: string): StoredRow {
  return { key, data, sum: rowSum(stamp, table, key, data) };
}

/** Reads what IndexedDB returned as a row of this table and this store, or throws `Damage`. */
export function checkedRow(stamp: string, table: string, raw: unknown): StoredRow {
  if (
    !isRecord(raw) ||
    typeof raw.key !== "string" ||
    typeof raw.data !== "string" ||
    typeof raw.sum !== "number"
  ) {
    throw new Damage(`${table} holds something that is no row`);
  }
  if (rowSum(stamp, table, raw.key, raw.data) !== raw.sum) {
    throw new Damage(`a row of ${table} does not match its checksum`);
  }
  return { key: raw.key, data: raw.data, sum: raw.sum };
}

/** A row that would not load back is refused before anything is written. */
export function encodeRow<Name extends RowTable>(
  table: Name,
  value: RowValues[Name],
): { readonly key: string; readonly data: string } {
  const wrong = wrongField(SHAPES[table], value);
  if (wrong !== null) throw new TypeError(`a row of ${table} has no valid ${wrong}`);
  return { key: rowKey(table, value), data: encodeValue(value) };
}

export function decodeRow<Name extends RowTable>(table: Name, row: StoredRow): RowValues[Name] {
  const value = decodeValue(row.data);
  const wrong = wrongField(SHAPES[table], value);
  if (wrong !== null) throw new Damage(`a row of ${table} has no valid ${wrong}`);
  const typed = value as RowValues[Name];
  if (rowKey(table, typed) !== row.key) throw new Damage(`a row of ${table} is under another key`);
  return typed;
}

/** The intent as its own row, and its steps. Throws `TypeError` for one that would not load back. */
export function splitIntent(intent: VaultIntent): {
  readonly row: IntentRow;
  readonly steps: readonly IntentStepRow[];
} {
  const wrong = wrongField(WHOLE_INTENT, intent);
  if (wrong !== null) throw new TypeError(`a row of intents has no valid ${wrong}`);
  const { steps, intentId } = intent;
  return {
    row: { ...intent, steps: steps === null ? null : steps.length },
    steps: (steps ?? []).map((step, index) => ({ intentId, index: index as never, step })),
  };
}

/** An intent of schema 2, which held its steps. */
export function decodeWholeIntent(row: StoredRow): VaultIntent {
  const value = decodeValue(row.data);
  const wrong = wrongField(WHOLE_INTENT, value);
  if (wrong !== null) throw new Damage(`a row of intents has no valid ${wrong}`);
  return value as VaultIntent;
}

/** The decided offers of a sync state. */
export function decidedOf(state: DeviceSyncState): readonly DecidedRow[] {
  const offers: unknown = state.coldStart?.decidedOffers ?? [];
  if (!Array.isArray(offers)) throw new TypeError("the sync state has no valid decidedOffers");
  return offers.map((offer, index) => ({ index, offer }));
}

/** The sync state as its record has it: the decided offers are rows of their own. */
export function withoutDecided(state: DeviceSyncState): DeviceSyncState {
  return state.coldStart === null
    ? state
    : { ...state, coldStart: { ...state.coldStart, decidedOffers: [] } };
}

export function encodeState(state: DeviceSyncState): string {
  const wrong = wrongField(STATE_SHAPE, state);
  if (wrong !== null) throw new TypeError(`the sync state has no valid ${wrong}`);
  return encodeValue(state);
}

export function decodeState(data: string): DeviceSyncState {
  const value = decodeValue(data);
  const wrong = wrongField(STATE_SHAPE, value);
  if (wrong !== null) throw new Damage(`the sync state has no valid ${wrong}`);
  return value as DeviceSyncState;
}

/** What `staged` says about one content. `sums` is null for content an older schema staged. */
export interface StagedRow {
  readonly size: number;
  readonly pieceBytes: number;
  readonly sums: readonly number[] | null;
}

export function pieceCount(row: StagedRow): number {
  return Math.ceil(row.size / row.pieceBytes);
}

export function encodeStaged(row: StagedRow): string {
  return encodeValue(row);
}

export function decodeStaged(data: string): StagedRow {
  const value = decodeValue(data);
  if (
    !isRecord(value) ||
    !isSafeCount(value.size) ||
    !isSafeCount(value.pieceBytes) ||
    value.pieceBytes === 0
  ) {
    throw new Damage("a row of staged has no valid size");
  }
  const row: StagedRow = { size: value.size, pieceBytes: value.pieceBytes, sums: null };
  if (value.sums === null) return row;
  const sums = value.sums;
  if (!Array.isArray(sums) || !sums.every(isSafeCount) || sums.length !== pieceCount(row)) {
    throw new Damage("a row of staged has no valid sums");
  }
  return { ...row, sums };
}
