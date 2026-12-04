/**
 * Owner decision AA after two pulled moves (FR-119; seed 3298, high-sequence, device B, with seed 152).
 * While device A is down the user deletes F's local file at P, and the server moves F to Q and on to R.
 * A reports F missing at P, then takes both moves in at once, and its missing item goes to R. A file the
 * user then saves at P is a new file, as after one move. Still continuing F, so that its create is
 * reported: A never reported F missing at P, and the last move was not delivered to A.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Seq, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, E1, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/q.md");
const R = path("archive/r.md");

interface Options {
  readonly reportedAtP?: boolean;
  readonly delivered?: boolean;
}

function serverMove(w: World, id: string, to: VaultPath, seq: bigint): void {
  w.commit({
    op: id,
    rev: `R-${id}`,
    kind: "move",
    hash: C1,
    path: to,
    origin: "api",
    seq: seq as Seq,
  });
}

function pulled(w: World, id: string, to: VaultPath, seq: bigint): void {
  w.ledger.recordEntryDelivered({
    device: A,
    epoch: E1,
    seq: seq as Seq,
    kind: "move",
    file: F,
    revision: rev(`R-${id}`),
    path: to,
  });
}

/** Whether the user's new file at P is one of its own. */
function newFile({ reportedAtP = true, delivered = true }: Options = {}): boolean {
  const w = new World();
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  serverMove(w, "OM", Q, 200n);
  serverMove(w, "ON", R, 201n);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  if (reportedAtP) w.ledger.noteMissingItem(A, F, P);
  pulled(w, "OM", Q, 200n);
  if (delivered) pulled(w, "ON", R, 201n);
  w.ledger.noteMissingItem(A, F, R);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: rev("R-ON"),
    contentHash: C2,
  });
  // The same bytes sent as F's edit are F's only when the save continued F.
  return w.ledger.identity.findings.some(
    (f) => f.clause === "G3:conflicting-link" && f.message.includes("OE"),
  );
}

test("seed 3298: the file saved where the missing file was is a new one after two pulled moves", () => {
  assert.equal(newFile(), true);
});

for (const [name, options] of [
  ["the device never reported it missing there", { reportedAtP: false }],
  ["the last move was not delivered to the device", { delivered: false }],
] as [string, Options][]) {
  test(`near miss: ${name}, so the save still continues it`, () => {
    assert.equal(newFile(options), false);
  });
}
