/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Target: `waitsForPath` / `occupiedBy` in packages/sim-kernel/src/invariants/convergence.ts
 * (`if (divergence.kind === "unbound-live") return true;`), introduced with `occupiedBy` by commit
 * 7f3038e and kept through f31a6c6.
 *
 * Wrong behaviour: device A HELD file F at P (seeded, synced). The user deletes F on A while A is
 * up (no crash, no restart: the delete counts as taken in). A drops the delete: it forgets F's
 * binding and never sends a delete. The user then renames G onto P; A sends that move and the
 * server rightly refuses it (`path-collision`: F is still live at P). A reports the usual blocked
 * item for G at P. F stays live on the server for ever and A has no binding for it: INV-1
 * `device:unbound-live` for F. The checker excuses it because G's blocked item "occupies" P and an
 * unbound live file is taken to be "waiting for the path" with no check that the device never
 * held it, although the ledger knows A held F and that the user deleted it there.
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertFinding,
  C1,
  C2,
  F,
  file,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const G_OLD = path("notes/g-old.md");

function refusedOntoDeleted(): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
  w.syncDevices();
  w.ledger.recordSeedFile({ device: A, path: G_OLD, contentHash: C2 });
  // The user deletes F on A, then renames G onto F's old path. A is up throughout.
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserMove({ device: A, fromPath: G_OLD, toPath: P, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
  // A sends only the move. No delete of F is ever queued or sent.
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

const onA = (w: World) => {
  const found = checkInv1(w.state, w.ledger).filter((f) => f.message.startsWith("device A"));
  console.log("INV-1 findings on A:", JSON.stringify(found));
  return found;
};

describe("AUDIT INV-1: a dropped user delete hidden by a refused move onto its path", () => {
  test("F, once held and deleted by the user, is unbound while live on the server", () => {
    assertFinding(onA(refusedOntoDeleted()), "INV-1", "device:unbound-live", /live file F/);
  });

  // Commit f31a6c6: the binding's `unheld` flag is the device's own store row. The ledger seeded F
  // on A with C1, so A did hold it; the flag alone makes G's bytes at P "not F's content yet".
  test("F kept bound at P with its store row flagged never-held, under G's bytes", () => {
    const w = refusedOntoDeleted();
    w.dev(A).bindings.push({ file: F, path: P, baseHash: C1, unheld: true });
    assertFinding(onA(w), "INV-1", "device:content", /file F holds/);
  });
});
