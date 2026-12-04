/**
 * FR-130 and FR-030 (seed 1002, device A). Device A's edit of F ended as conflict copy G, and A's
 * own queued move of it, committed after that, put G at M where the user had moved the local file.
 * The web then moved G on; A had queued edits of it and applied nothing. The user deletes the local
 * file at M and saves a new one there before A's delete check runs. The check finds a file, so the
 * new file is sent as an edit of G, as at the copy's server path
 * (`ghost-delete-check-occupied-adopted-copy`). Still reported: the server never committed A's move,
 * the check found the path empty, and the local file had left the path and come back meanwhile.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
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

const G = file("G");
const COPY = path("notes/a-copy.md");
const M = path("daily/b.md");
const ON = path("archive/c.md");
const RG1 = rev("RG1");

interface Options {
  readonly ownMove?: boolean;
  readonly empty?: boolean;
  readonly leftBetween?: boolean;
}

function shape({ ownMove = true, empty = false, leftBetween = false }: Options = {}): string[] {
  const w = new World();
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  // The user moves the file before the copy is made, so the copy's server line starts elsewhere.
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: M, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  if (ownMove) {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM"),
      kind: "move",
      file: G,
      path: M,
      base: RG1,
      contentHash: null,
    });
    w.commit({ op: "OM", rev: "RG2", kind: "move", hash: C2, file: G, path: M });
  }
  w.commit({ op: "OW", rev: "RG3", kind: "move", hash: C2, file: G, path: ON, origin: "web" });
  if (leftBetween) {
    w.ledger.recordLocalMove({ device: A, fromPath: M, toPath: ON, contentHash: C2 });
    w.ledger.recordLocalMove({ device: A, fromPath: ON, toPath: M, contentHash: C2 });
  }
  w.ledger.recordUserDelete({ device: A, path: M, localHash: C2 });
  w.ledger.recordUserSave({
    device: A,
    path: M,
    contentHash: C4,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultHash({ device: A, path: M, contentHash: empty ? null : C4 });
  w.ledger.recordVaultRead({ device: A, path: M, contentHash: C4 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C4,
    target: { file: G },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: M,
    base: rev("RG3"),
    contentHash: C4,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("the new file where the device's own move had put the copy may be sent as the copy's edit", () => {
  assert.deepEqual(shape(), []);
});

for (const [name, options] of [
  ["the server never committed the device's move", { ownMove: false }],
  ["the check found the path empty", { empty: true }],
  ["the local file had left the path since", { leftBetween: true }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.notDeepEqual(shape(options), []);
  });
}
