/**
 * INV-1 after a selective-sync rule ends (owner decision I, 2026-11-22; seed 338). When the rules
 * include a folder again, the device fetches the server files it skipped there. While the fetch is
 * pending it holds a binding with no content (`unheld`), and INV-1 is asserted only at quiescence,
 * so the pending state needs no exemption. A released file that is never fetched must still be
 * reported, whether the device dropped its record (seed 338 before the fix) or left the binding
 * unfetched.
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, assertClean, assertFinding, C1, F, P, World } from "./invariant-fixtures.js";

/** Device A excluded `notes/`, then the rule ended; A holds no local file for F at notes/a.md. */
function released(): World {
  const w = new World();
  w.dev(A).files = [];
  w.dev(A).bindings = [];
  w.ledger.endCause(w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" }));
  return w;
}

describe("INV-1 after a rule ends (decision I)", () => {
  test("a released file the device fetched is clean", () => {
    const w = released();
    w.dev(A).files.push({ path: P, contentHash: C1 });
    w.dev(A).bindings.push({ file: F, path: P, baseHash: C1 });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a released file whose record was dropped and never fetched is reported", () => {
    const w = released();
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /notes\/a\.md/);
  });

  test("a released file bound as not held and never fetched is reported", () => {
    const w = released();
    w.dev(A).bindings.push({ file: F, path: P, baseHash: C1, unheld: true });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /notes\/a\.md/);
  });
});
