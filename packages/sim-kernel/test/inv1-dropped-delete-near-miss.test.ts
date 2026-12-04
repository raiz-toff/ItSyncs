/**
 * INV-1, checker audit D finding 1. A file the device waits to place under a refused file's item
 * (`waitsForPath`, `occupiedBy`) is explained only while the device owes the server no delete of it.
 * These tests pin the decided side of `audit-dropped-delete-under-occupier.test.ts`: the same
 * set-up where the user's delete of F reached the server's line of F, so the delete was not dropped.
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, assertClean, C1, C2, C3, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const G_OLD = path("notes/g-old.md");

function refusedOntoDeleted(): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
  w.syncDevices();
  w.ledger.recordSeedFile({ device: A, path: G_OLD, contentHash: C2 });
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  // Another device's edit of F reaches the server after the user's delete: the reconcile discards
  // the delete (FR-068), so the device owes none and F is a file it merely waits to place.
  w.commit({ op: "OB", rev: "RB", kind: "edit", hash: C3 });
  w.ledger.recordUserMove({ device: A, fromPath: G_OLD, toPath: P, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: G,
    path: P,
    base: rev("RG"),
    contentHash: null,
  });
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  const a = w.dev(A);
  a.files = [{ path: P, contentHash: C2 }];
  a.bindings = [{ file: G, path: P, baseHash: C2 }];
  a.items.push({ kind: "blocked", path: P, file: G, contentHash: null, targetPath: null });
  return w;
}

describe("INV-1: a file waiting for a refused file's path (checker audit D finding 1)", () => {
  test("a revision of F committed after the user's delete leaves F waiting for the path", () => {
    const w = refusedOntoDeleted();
    assertClean(
      checkInv1(w.state, w.ledger).filter(
        (f) => f.message.startsWith("device A") && f.message.includes("live file F"),
      ),
    );
  });
});
