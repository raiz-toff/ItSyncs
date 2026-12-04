import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { toCounter, toSafeCount, toSeq, toServerTimeMs } from "@obsidockd/protocol";
import type {
  ColdStartRecord,
  DeleteHold,
  DeviceRecord,
  DiskFindingRecord,
  EpochRecord,
  File,
  JournalEntry,
  LineageRecord,
  OperationRecord,
  PendingPlainChange,
  PositionRecord,
  Revision,
  ServerMeta,
  SyncHold,
  UndoPoint,
  UploadSession,
  Vault,
  VaultRestoreJob,
} from "#src/index.js";

const TASKS = fileURLToPath(
  new URL("../../../../specs/001-sync-protocol/tasks.md", import.meta.url),
);

function citedFields(taskId: string): Map<string, string[]> {
  const line = readFileSync(TASKS, "utf8")
    .split("\n")
    .find((l) => new RegExp(`^- \\[.\\] ${taskId} `).test(l));
  assert.ok(line, `${taskId} not found`);
  const out = new Map<string, string[]>();
  for (const m of line.matchAll(/`([A-Z][A-Za-z]+)\.([a-zA-Z]+)`/g)) {
    const list = out.get(m[1] as string) ?? [];
    list.push(m[2] as string);
    out.set(m[1] as string, list);
  }
  return out;
}

/** An opaque value, for fields whose content these tests do not look at. */
const X = "x" as never;
const SEQ = toSeq(9007199254740993n);
const TIME = toServerTimeMs(1);
const COUNT = toSafeCount(1);
const POSITION = { seq: SEQ, check: X, epoch: X, tag: X };
const keys = (v: object): string[] => Object.keys(v).sort();
const expectKeys = (cited: Map<string, string[]>, entity: string, value: object): void => {
  assert.deepEqual(keys(value), [...(cited.get(entity) as string[])].sort(), entity);
};

const syncHold: SyncHold = { reason: "restore-suspected", startedAt: TIME, evidenceEpochs: [X] };

test("T035: the journal entities hold exactly the cited fields", () => {
  const meta: ServerMeta = {
    currentEpoch: X,
    secretGeneration: COUNT,
    secretReplaced: false,
    syncHold: null,
    evidenceAcceptPending: false,
    devicesSuspendedSince: null,
  };
  const epoch: EpochRecord = {
    epoch: X,
    status: "current",
    origin: "issued",
    cause: "first-start",
    createdAt: TIME,
  };
  const vault: Vault = { vaultId: "v", nextSeq: SEQ, head: SEQ, headCheck: X, entryCount: COUNT };
  const file: File = {
    fileId: X,
    vaultId: "v",
    path: X,
    canonicalKey: X,
    state: "live",
    latestRevision: X,
    latestContentRevision: X,
    latestPathRevision: X,
    conflictCopyOf: null,
    lastAppliedRevision: null,
  };
  const revision: Revision = {
    revisionId: X,
    fileId: X,
    parents: [],
    contentHash: X,
    size: X,
    path: X,
    canonicalKey: X,
    state: "live",
    changes: ["content"],
    origin: "device",
    operationId: X,
    seq: SEQ,
    fileOrdinal: COUNT,
    role: "current",
    envelope: null,
  };
  const entry: JournalEntry = {
    vaultId: "v",
    seq: SEQ,
    kind: "edit",
    fileId: null,
    revisions: [],
    members: [],
    operationId: X,
    autoMerged: false,
    holdId: null,
    device: null,
    envelope: null,
  };
  const position: PositionRecord = { vaultId: "v", seq: SEQ, check: X };
  const operation: OperationRecord = {
    vaultId: "v",
    operationId: X,
    kind: "edit",
    target: null,
    base: null,
    contentHash: null,
    outcome: "committed",
    result: {},
    decidedAtHead: SEQ,
  };
  const cited = citedFields("T035");
  assert.deepEqual([...cited.keys()].sort(), [
    "EpochRecord",
    "File",
    "JournalEntry",
    "OperationRecord",
    "PositionRecord",
    "Revision",
    "ServerMeta",
    "Vault",
  ]);
  expectKeys(cited, "ServerMeta", meta);
  expectKeys(cited, "EpochRecord", epoch);
  expectKeys(cited, "Vault", vault);
  expectKeys(cited, "File", file);
  expectKeys(cited, "Revision", revision);
  expectKeys(cited, "JournalEntry", entry);
  expectKeys(cited, "PositionRecord", position);
  expectKeys(cited, "OperationRecord", operation);
});

test("T036: the device-facing entities hold exactly the cited fields", () => {
  const device: DeviceRecord = {
    deviceId: "d",
    vaultId: "v",
    currentLineage: null,
    lastCounter: toCounter(9007199254740993n),
    lastRequestDigest: null,
    lastDeclaredCursor: SEQ,
    reconcileOpen: false,
    cursorAdvancedAt: TIME,
    lastAckAt: TIME,
    report: null,
    lastContactAt: TIME,
    lastRejection: null,
    flags: [],
  };
  const lineage: LineageRecord = { lineage: X, deviceId: "d", epoch: X, status: "current" };
  const coldStart: ColdStartRecord = { deviceId: "d", coldStartId: X, lineage: X, epoch: X };
  const upload: UploadSession = {
    vaultId: "v",
    deviceId: "d",
    contentHash: X,
    epoch: X,
    chunkSize: X,
    totalSize: X,
    received: [],
    lastActivityAt: TIME,
  };
  const hold: DeleteHold = {
    holdId: X,
    vaultId: "v",
    fileId: X,
    base: X,
    operationId: X,
    deviceId: "d",
    state: "pending",
  };
  const cited = citedFields("T036");
  assert.deepEqual([...cited.keys()].sort(), [
    "ColdStartRecord",
    "DeleteHold",
    "DeviceRecord",
    "LineageRecord",
    "SyncHold",
    "UploadSession",
  ]);
  expectKeys(cited, "DeviceRecord", device);
  expectKeys(cited, "LineageRecord", lineage);
  expectKeys(cited, "ColdStartRecord", coldStart);
  expectKeys(cited, "UploadSession", upload);
  expectKeys(cited, "DeleteHold", hold);
  expectKeys(cited, "SyncHold", syncHold);
});

test("T037: the plain-file and restore job entities hold exactly the cited fields", () => {
  const plain: PendingPlainChange = {
    vaultId: "v",
    seq: SEQ,
    fileId: X,
    ordinal: COUNT,
    action: "write",
    fromPath: null,
    toPath: X,
    contentHash: X,
    state: "pending",
    preservedDiskHashes: [],
  };
  const undo: UndoPoint = {
    undoPointId: X,
    vaultId: "v",
    position: POSITION,
    restorePosition: POSITION,
    restoreJobId: X,
    createdAt: TIME,
  };
  const job: VaultRestoreJob = {
    jobId: X,
    kind: "restore",
    vaultId: "v",
    undoPointId: X,
    nextFile: null,
    state: "running",
    listed: [],
  };
  const finding: DiskFindingRecord = {
    findingId: X,
    occurrence: COUNT,
    vaultId: "v",
    category: "genuine-edit",
    path: X,
    fileId: null,
    contentHash: null,
    baseRevision: null,
    unavailableReason: null,
    state: "held",
    foundAt: TIME,
  };
  const cited = citedFields("T037");
  assert.deepEqual([...cited.keys()].sort(), [
    "DiskFindingRecord",
    "PendingPlainChange",
    "UndoPoint",
    "VaultRestoreJob",
  ]);
  expectKeys(cited, "PendingPlainChange", plain);
  expectKeys(cited, "UndoPoint", undo);
  expectKeys(cited, "VaultRestoreJob", job);
  expectKeys(cited, "DiskFindingRecord", finding);
});

test("every sequence and counter the entities hold is a bigint above 2^53 without loss", () => {
  const vault: Vault = { vaultId: "v", nextSeq: SEQ, head: SEQ, headCheck: X, entryCount: COUNT };
  assert.equal(vault.nextSeq, 9007199254740993n);
  assert.equal(typeof vault.head, "bigint");
});
