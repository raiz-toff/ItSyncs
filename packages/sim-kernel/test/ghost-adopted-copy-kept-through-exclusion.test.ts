/**
 * Decision I with FR-030 (seed 26 at 253 actions, device B; G4). The device's conflict copy of
 * the user's file was acknowledged, so the device moved the user's file to the copy's path itself
 * and a response delivered that path to it for the copy file. A rule then excluded the folder and
 * the schedule ended it; the device, having lost its store, recorded the local file it found at
 * the copy's path as the user's own new file and queued a create, not a reconcile offer. The
 * create carries the adopted copy's version, which lies there.
 *
 * Still reported: the same create with no rule over the path, when the copy's path was delivered
 * only to another device, when a machine wrote the bytes there and the user's file is elsewhere,
 * and when the user moved the file on, so it no longer lies at the copy's path.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { A, C2, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("archive/a-copy.md");
const ELSEWHERE = path("notes/z.md");

interface Options {
  /** Whether a rule over archive/ began and ended before the create. */
  readonly rule?: boolean;
  /** The device a response gives the copy's path to. */
  readonly deliverTo?: DeviceId;
  /** A moved the user's file to the copy's path; otherwise a machine wrote the bytes there. */
  readonly movedToCopy?: boolean;
  /** The user moved the file on from the copy's path before the create. */
  readonly movedOn?: boolean;
}

function world(options: Options = {}): World {
  const w = new World();
  const { ledger } = w;
  ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.sendConflictCopy(A, "O3", C2, R1);
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", {
    base: R1,
    hash: C2,
    revisions: [rev("RG1")],
  });
  w.acknowledge(A, "O3", "conflict-copy", rev("RG1"), C2);
  if (options.movedToCopy ?? true) {
    ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: C2 });
  } else {
    ledger.recordLocalWrite({ device: A, path: COPY, contentHash: C2 });
  }
  ledger.recordDelivery({
    device: options.deliverTo ?? A,
    file: G,
    revision: rev("RG1"),
    path: COPY,
  });
  if (options.rule ?? true) {
    const rule = ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    ledger.endCause(rule);
  }
  ledger.recordStoreDestroyed({
    device: A,
    localFiles: [{ path: COPY, contentHash: C2 }],
    storeHashes: [],
    serverDurableHashes: [],
  });
  if (options.movedOn) {
    ledger.recordUserMove({ device: A, fromPath: COPY, toPath: ELSEWHERE, leavesSyncedSet: false });
  }
  ledger.recordVaultRead({ device: A, path: COPY, contentHash: C2 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: COPY },
  });
  ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: COPY,
    base: null,
    contentHash: C2,
  });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("decision I with FR-030: a create of the adopted copy's file kept through an exclusion", () => {
  test("seed 26: the create at the copy's path carries the adopted copy", () => {
    assert.deepEqual(clauses(world()), []);
  });
});

describe("near misses: the same create stays reported", () => {
  test("no rule of the device covered the copy's path", () => {
    assert.deepEqual(clauses(world({ rule: false })), ["G4:no-provenance"]);
  });

  test("the copy's path was delivered to another device only", () => {
    assert.deepEqual(clauses(world({ deliverTo: "B" })), ["G4:no-provenance"]);
  });

  test("a machine wrote the bytes at the copy's path; the user's file is elsewhere", () => {
    assert.deepEqual(clauses(world({ movedToCopy: false })), ["G4:no-provenance"]);
  });

  test("the user moved the file on, so it no longer lies at the copy's path", () => {
    assert.deepEqual(clauses(world({ movedOn: true })), ["G4:no-provenance"]);
  });
});
