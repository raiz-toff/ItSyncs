/**
 * INV-1 and decision AS (seed 5571, device A). The user deletes a local file after the device's reconcile
 * offered it and before the server commits the offer as a new server file G. The ledger follows that
 * delete to G (`deleteFollowedAs`). The device crashes before it records the delete, so it never took it
 * in, and reports G missing (FR-119). The delete explains G's missing item, as the user's unobserved
 * delete of any file does.
 *
 * Still reported: no crash, so the delete counts as taken in; a delete made before the offer (decision P);
 * no delete; and a later request to download the file again.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, F, file, op, P, path, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");

interface Shape {
  readonly order?: readonly ("offer" | "delete" | "commit")[];
  readonly deletes?: boolean;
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
  const { order = ["offer", "delete", "commit"], deletes = true, crash = true } = shape;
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
    if (step === "delete" && deletes) {
      w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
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
      w.acknowledge(A, "OF", "committed", "RG" as never, C2);
    }
  }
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

describe("INV-1: the missing new file of a delete the device never took in (decision AS)", () => {
  test("seed 5571: accepted", () => {
    assert.equal(missingReported(offered()), 0);
  });

  test("still reported: the device did not crash", () => {
    assert.equal(missingReported(offered({ crash: false })), 1);
  });

  test("still reported: the user deleted the file before the offer was sent (decision P)", () => {
    assert.equal(missingReported(offered({ order: ["delete", "offer", "commit"] })), 1);
  });

  test("still reported: the user deleted nothing", () => {
    assert.equal(missingReported(offered({ deletes: false })), 1);
  });

  test("still reported: the user asked to download the file again since", () => {
    const w = offered();
    w.ledger.recordDownloadAgainChoice({ device: A, file: G });
    assert.equal(missingReported(w), 1);
  });
});
