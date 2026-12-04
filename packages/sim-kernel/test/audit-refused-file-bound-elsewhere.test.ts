/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Target: `causeNames` + `causeExplains` in packages/sim-kernel/src/invariants/convergence.ts
 * (`if (cause.contentHash === null) return divergence.kind === "path";`) with the file-naming
 * path-outcome cause of commit 7f3038e, which commit 35c5b5c keeps standing until an acknowledged
 * delete or move of the file. Decision BA (e45b041) allows the refused file to stand at another
 * path than the refused one only after a later move answered `move-stale`.
 *
 * Wrong behaviour: A's move of F from P to Q is refused (`path-collision`); A keeps F blocked at
 * Q. The user then moves F from Q to R, a free path, while A is up. A records the move locally
 * (binds F at R) and never sends it: no operation, no `move-stale`, no answer of any kind. The
 * server keeps F at P for ever. The stale blocked item at Q, whose cause names F and the path Q,
 * excuses the `device:path` difference of F at R, because a cause that names the file is never
 * compared with the path where the difference is.
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, assertFinding, C1, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const R = path("notes/r.md");

describe("AUDIT INV-1: a refused file's later move the device never sent", () => {
  test("F bound at R, refused at Q, live at P on the server", () => {
    const w = new World();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM"),
      kind: "move",
      file: F,
      path: Q,
      base: R1,
      contentHash: null,
    });
    w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
    // The user's fix: move F on to a free path. A never sends anything for it.
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: R, leavesSyncedSet: false });
    const a = w.dev(A);
    a.files = [{ path: R, contentHash: C1 }];
    a.bindings = [{ file: F, path: R, baseHash: C1 }];
    a.items.push({ kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null });

    const onA = checkInv1(w.state, w.ledger).filter((f) => f.message.startsWith("device A"));
    console.log("INV-1 findings on A:", JSON.stringify(onA));
    assertFinding(onA, "INV-1", "device:path", /file F is at notes\/r\.md/);
  });
});
