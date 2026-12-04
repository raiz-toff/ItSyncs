/**
 * Decisions AP and AW (seed 2216, recovery, device D). Device A's version C2 was sent as a conflict
 * copy and saved over with C4; a `device-clone` then copied A's vault and queue. The clone D sends
 * the queued conflict copy, is told of copy file G, and sends C4, which its vault started with, as
 * G's edit. D's local file is the harness's copy of A's save of C4, which replaced the copied
 * version, so the edit traces. Still reported: the same bytes in a file the clone did not inherit,
 * and a copy never acknowledged to the clone.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const COPY = path("notes/a-copy.md");
const RG1 = rev("RG1");

interface Options {
  readonly inherits?: boolean;
  readonly acknowledged?: boolean;
}

function cloned({ inherits = true, acknowledged = true }: Options = {}): string[] {
  const w = new World();
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("O3"),
    contentHash: C2,
    target: { file: F },
  });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C4,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(A, D, [
    { operationId: op("O3"), kind: "conflict-copy", target: { kind: "file", file: F } },
  ]);
  if (inherits) {
    w.ledger.recordSeedFile({ device: D, path: P, contentHash: C4 });
  } else {
    w.ledger.recordUserSave({
      device: D,
      path: P,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  if (acknowledged) w.acknowledge(D, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordVaultRead({ device: D, path: P, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: COPY,
    base: RG1,
    contentHash: C4,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("the clone's inherited file is the copy's content", () => {
  assert.deepEqual(cloned(), []);
});

test("still reported: a file with the same bytes the clone did not inherit", () => {
  assert.deepEqual(cloned({ inherits: false }), ["G3:conflicting-link"]);
});

test("still reported: the copy was never acknowledged to the clone", () => {
  assert.deepEqual(cloned({ acknowledged: false }), ["G3:conflicting-link"]);
});
