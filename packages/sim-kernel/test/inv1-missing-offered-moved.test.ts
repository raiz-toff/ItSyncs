/**
 * INV-1, FR-068 and decision F (seed 1871, mixed, device A). The device's cold-start reconcile offers the
 * queued save of F at P. The user moves the local file away and deletes it where it then stands; the server
 * commits the offer as a new server file G beside F, which it moved to Q. The device crashes before it records
 * the move, so it never took it in, and reports G missing at P (FR-119). The move explains G's missing item.
 *
 * Still reported: no crash, so the move counts as taken in; a move made before the offer; a move from another
 * path; no move; a file the user saved at P since; an offer not committed as the file; and a later
 * request to download the file again.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, F, file, op, P, path, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");
const M = path("notes/moved.md");
const E = path("notes/else.md");

interface Shape {
  readonly order?: readonly ("offer" | "move" | "commit")[];
  readonly from?: typeof P | null;
  readonly outcome?: "committed" | "conflict-copy";
  readonly savesAgain?: boolean;
  readonly crash?: boolean;
}

function saveAndRead(w: World, hash: typeof C2, from: typeof C2 | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
}

/** A's queued save over F at P is offered there, and the server, where F moved to Q, commits it as G. */
function offered(shape: Shape = {}): World {
  const { order = ["offer", "move", "commit"], from = P, crash = true } = shape;
  const { outcome = "committed", savesAgain = false } = shape;
  const w = new World();
  saveAndRead(w, C2, C1);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: F },
  });
  w.commit({ op: "O-web", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  for (const step of order) {
    if (step === "move" && from !== null) {
      w.ledger.recordUserMove({ device: A, fromPath: from, toPath: M, leavesSyncedSet: false });
      w.ledger.recordUserDelete({ device: A, path: M, localHash: C2 });
    }
    if (step === "offer") {
      w.ledger.recordOperationSent({
        device: A,
        operationId: op("OF"),
        kind: "reconcile-offer",
        file: null,
        path: P,
        base: null,
        contentHash: C2,
        fromQueuedOperation: true,
      });
    }
    if (step === "commit") {
      w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
      w.acknowledge(A, "OF", outcome, "RG" as never, C2);
    }
  }
  if (savesAgain) saveAndRead(w, C3, null);
  if (crash) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  for (const device of [A, B]) {
    const d = w.dev(device);
    d.files = [{ path: Q, contentHash: C1 }];
    d.bindings = [
      { file: F, path: Q, baseHash: C1 },
      { file: G, path: P, baseHash: C2 },
    ];
  }
  w.dev(B).files.push({ path: P, contentHash: C2 });
  w.dev(A).items.push({ kind: "missing", path: P, file: G, contentHash: null });
  return w;
}

function missingReported(w: World): number {
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.clause === "device:local-absent" && f.message.includes(`file ${G} `),
  ).length;
}

describe("INV-1: the missing new file of an offer whose file the user moved away unseen", () => {
  test("seed 1871: accepted", () => {
    assert.equal(missingReported(offered()), 0);
  });

  test("still reported: the device did not crash", () => {
    assert.equal(missingReported(offered({ crash: false })), 1);
  });

  test("still reported: the user moved the file before the offer was sent", () => {
    assert.equal(missingReported(offered({ order: ["move", "offer", "commit"] })), 1);
  });

  test("still reported: the user moved another file, or none", () => {
    assert.equal(missingReported(offered({ from: E })), 1);
    assert.equal(missingReported(offered({ from: null })), 1);
  });

  test("still reported: the user saved a file at the path since", () => {
    assert.equal(missingReported(offered({ savesAgain: true })), 1);
  });

  test("still reported: the offer was not committed as the file", () => {
    assert.equal(missingReported(offered({ outcome: "conflict-copy" })), 1);
  });

  test("still reported: the user asked to download the file again since", () => {
    const w = offered();
    w.ledger.recordDownloadAgainChoice({ device: A, file: G });
    assert.equal(missingReported(w), 1);
  });
});
