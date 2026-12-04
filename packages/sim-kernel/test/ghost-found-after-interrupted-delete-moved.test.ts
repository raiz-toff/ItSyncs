/**
 * Decision AU for a moved file (seed 4713, mixed, device A; decision F2). Device A pulls the delete of
 * F, removes F's local file, and crashes before the commit that ends F's binding is durable. While A is
 * down the user moves another file onto that path. After the restart A still binds the path to F and
 * takes the file it finds for F returning. Still reported: the move was made with the device up or
 * after the restart, the binding had ended, no delete was delivered, A took the move in, A reported F
 * missing there, and other bytes were read there first.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Seq } from "@obsidockd/protocol";
import { A, C1, C2, C3, E1, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const NEW = path("notes/new.md");

interface Options {
  readonly when?: "down" | "before-crash" | "after-restart";
  readonly ended?: boolean;
  readonly delivered?: boolean;
  readonly takenIn?: boolean;
  readonly missing?: boolean;
  readonly otherRead?: boolean;
}

function run({
  when = "down",
  ended = false,
  delivered = true,
  takenIn = false,
  missing = false,
  otherRead = false,
}: Options = {}): string[] {
  const w = new World();
  const move = (): void => {
    w.ledger.recordUserMove({ device: A, fromPath: NEW, toPath: P, leavesSyncedSet: false });
    if (takenIn) {
      w.ledger.recordPathOperationQueued({
        device: A,
        kind: "move",
        files: [],
        queued: [op("ON")],
        toPaths: [P],
      });
    }
  };
  w.ledger.recordUserSave({
    device: A,
    path: NEW,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: NEW, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("ON"),
    contentHash: C2,
    target: { path: NEW },
  });
  w.commit({ op: "O-del", rev: "RD", kind: "delete", hash: C1, state: "deleted", origin: "web" });
  if (delivered) {
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: E1,
      seq: 101n as Seq,
      kind: "delete",
      file: F,
      revision: rev("RD"),
      path: P,
    });
  }
  w.ledger.recordLocalRemoval(A, P);
  if (ended) w.ledger.noteBindingEnded(A, F);
  if (when === "before-crash") move();
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  if (missing) w.ledger.noteMissingItem(A, F, P);
  if (when === "down") move();
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  if (when === "after-restart") move();
  if (otherRead) w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: rev("R1"),
    contentHash: C2,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("seed 4713: the file moved onto the emptied path while the device was down is the file returning", () => {
  assert.deepEqual(run(), []);
});

for (const [name, options] of [
  ["the file was moved there before the crash", { when: "before-crash" }],
  ["the file was moved there after the restart", { when: "after-restart" }],
  ["the device had durably ended the binding", { ended: true }],
  ["no delete of the bound file was delivered", { delivered: false }],
  ["the device took the move in", { takenIn: true }],
  ["the device reported the bound file missing there", { missing: true }],
  ["the device read other bytes there first", { otherRead: true }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(run(options), ["G3:conflicting-link"]);
  });
}
