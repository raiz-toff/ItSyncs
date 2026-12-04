import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Binding,
  type BlockedItem,
  type ColdStartProgress,
  type DeviceSyncState,
  type HeldItem,
  type LocalExclusion,
  type MissingItem,
  type QueueItem,
  type StagedContent,
  toCounter,
  toSafeCount,
  toSeq,
  type VaultIntent,
} from "#src/index.js";
import {
  CS1,
  EPOCH1,
  FILE1,
  HASH1,
  HOLD1,
  OP1,
  path,
  position,
  REV1,
  ref,
  signedEpoch,
  signedLineage,
} from "./fixtures.js";

const TASKS = fileURLToPath(
  new URL("../../../../specs/001-sync-protocol/tasks.md", import.meta.url),
);

/** The `Entity.field` names a task line cites, grouped by entity, in the order cited. */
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

const STAMP = Uint8Array.from({ length: 16 }, (_, i) => i);
const KEY = "notes/a.md" as never;

const coldStart: ColdStartProgress = {
  coldStartId: CS1,
  beganUnder: EPOCH1,
  lineage: signedLineage,
  snapshot: position(5n),
  seen: position(6n),
  manifestPage: "p2",
  decidedOffers: [{ path: path("a.md"), hash: HASH1, outcome: "matched-history" }],
  frozenOffers: [{ operationId: OP1, path: path("a.md"), hash: HASH1, fromQueuedOperation: false }],
};

const syncState: DeviceSyncState = {
  storeStamp: STAMP,
  epoch: signedEpoch,
  lineage: signedLineage,
  counter: toCounter(9007199254740993n),
  cursor: position(5n),
  seen: position(6n),
  outstanding: { counter: toCounter(3n), kind: "push", operationIds: [OP1] },
  lastPull: { atHead: true, epoch: EPOCH1 },
  firstPullPending: false,
  coldStart,
};

const binding: Binding = {
  fileId: FILE1,
  path: path("a.md"),
  canonicalKey: KEY,
  base: ref(REV1),
  baseHash: HASH1,
  heldContentSeq: toSeq(9007199254740993n),
  lastAck: { revisionId: REV1, seq: toSeq(5n) },
  appliedSeq: toSeq(5n),
  needsCurrent: false,
  pending: {
    base: ref(REV1),
    baseHash: HASH1,
    heldContentSeq: toSeq(6n),
    appliedSeq: toSeq(6n),
    path: path("b.md"),
    canonicalKey: KEY,
  },
};

const queueItem: QueueItem = {
  operationId: OP1,
  position: toSafeCount(1),
  kind: "move",
  status: "recorded",
  target: { kind: "file", file: FILE1 },
  base: ref(REV1),
  contentHash: null,
  deviceVersionHash: null,
  derivedFromHash: HASH1,
  derivedFromPath: path("a.md"),
  staleRounds: toSafeCount(0),
  movedOutOfSyncedSet: false,
  fromQueuedOperation: false,
};

const staged: StagedContent = { contentHash: HASH1, bytesRef: "blob-1" };
const blocked: BlockedItem = {
  path: path("a.md"),
  reason: "path-collision",
  fileId: null,
  operationId: OP1,
  contentHash: HASH1,
  targetPath: null,
};
const held: HeldItem = { path: path("a.md"), contentHash: HASH1, fileId: FILE1, epoch: EPOCH1 };
const missing: MissingItem = { fileId: FILE1, path: path("a.md"), holdId: HOLD1 };
const exclusion: LocalExclusion = { fileId: FILE1, path: path("a.md"), kind: "quarantine" };
const intent: VaultIntent = {
  intentId: toSafeCount(1),
  action: "write",
  started: false,
  awaitingCopy: false,
  waiting: false,
  steps: null,
  nextStep: toSafeCount(0),
  path: path("a.md"),
  toPath: null,
  contentHash: HASH1,
  expectedSource: "absent",
  expectedTarget: HASH1,
};

const keys = (v: object): string[] => Object.keys(v).sort();

const DATA_MODEL = fileURLToPath(
  new URL("../../../../specs/001-sync-protocol/data-model.md", import.meta.url),
);

/**
 * Fields data-model.md gained after the task that defined the entity, by owner decision. T033 is
 * done and its line is not rewritten, so each such field is checked against data-model.md instead.
 */
const ADDED_AFTER: Readonly<Record<string, readonly string[]>> = {
  // Owner decision of 2026-11-22: the occupied path of a rule 2a blocked item (section 3.5).
  BlockedItem: ["targetPath"],
};

/** The fields the data-model.md section 3.5 row of `entity` lists, in order. */
function dataModelItemFields(entity: string): string[] {
  const row = readFileSync(DATA_MODEL, "utf8")
    .split("\n")
    .find((l) => l.startsWith(`| \`${entity}\` |`));
  assert.ok(row, `${entity} row not found in data-model.md`);
  const fields = row.split("|")[2] as string;
  return [...fields.matchAll(/`([a-zA-Z]+)`/g)].map((m) => m[1] as string);
}

/** The fields an entity must hold: those its task cites and any data-model.md added since. */
function expectedFields(cited: Map<string, string[]>, entity: string): string[] {
  return [...(cited.get(entity) as string[]), ...(ADDED_AFTER[entity] ?? [])].sort();
}

test("T032: the sync state, binding, queue item and staged content hold exactly the cited fields", () => {
  const cited = citedFields("T032");
  assert.deepEqual([...cited.keys()].sort(), [
    "Binding",
    "DeviceSyncState",
    "QueueItem",
    "StagedContent",
  ]);
  assert.deepEqual(keys(syncState), [...(cited.get("DeviceSyncState") as string[])].sort());
  assert.deepEqual(keys(binding), [...(cited.get("Binding") as string[])].sort());
  assert.deepEqual(keys(queueItem), [...(cited.get("QueueItem") as string[])].sort());
  assert.deepEqual(keys(staged), [...(cited.get("StagedContent") as string[])].sort());
});

test("T033: the item, intent and reconcile entities hold exactly the cited fields", () => {
  const cited = citedFields("T033");
  assert.deepEqual([...cited.keys()].sort(), [
    "BlockedItem",
    "ColdStartProgress",
    "HeldItem",
    "LocalExclusion",
    "MissingItem",
    "VaultIntent",
  ]);
  assert.deepEqual(keys(blocked), expectedFields(cited, "BlockedItem"));
  assert.deepEqual(keys(blocked), dataModelItemFields("BlockedItem").sort());
  assert.deepEqual(keys(held), [...(cited.get("HeldItem") as string[])].sort());
  assert.deepEqual(keys(missing), [...(cited.get("MissingItem") as string[])].sort());
  assert.deepEqual(keys(exclusion), [...(cited.get("LocalExclusion") as string[])].sort());
  assert.deepEqual(keys(intent), [...(cited.get("VaultIntent") as string[])].sort());
  assert.deepEqual(keys(coldStart), [...(cited.get("ColdStartProgress") as string[])].sort());
});

test("a counter and a sequence in the device state are bigint, never number", () => {
  assert.equal(typeof syncState.counter, "bigint");
  assert.equal(typeof binding.heldContentSeq, "bigint");
  assert.equal(typeof binding.appliedSeq, "bigint");
  assert.equal(typeof position(1n).seq, "bigint");
  assert.equal(syncState.counter, 9007199254740993n);
});
