/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Targets `acrossCloneInheritance` in packages/sim-kernel/src/invariants/device.ts (commit e26f72c,
 * decision AW, seed 636).
 *
 * Wrong behaviour: device A holds the user's unsent save C2 at P, derived from C1 (revision R1).
 * Another device then commits C3 as revision RB of the same file; A never sees it, so A's store
 * still binds P to F at R1/C1. The harness clones A onto D: the copied store binds P to F with base
 * content C1 (the harness's own record, `recordClonedStore`). D sends the inherited bytes C2 as an
 * edit of F naming RB (content C3) as its base. The server takes the base as current and commits
 * C2 over C3: the other device's newer content is silently overwritten by an edit that was derived
 * from C1 (the SP-270 / SP-289 fault). INV-11 must report it (`base-content`): the change was
 * derived from C1, the content the cloned store's binding held, not from C3.
 *
 * The rule reads the derivation off the base the device itself names: any revision of the file at
 * that path committed before the copy is accepted, so the base-content comparison is base against
 * itself. The cloned store's recorded base content (C1) and the source save's recorded origin (C1)
 * are both on the harness's record and neither is consulted.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C1, C2, C3, F, op, P, R1, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";

function world(staleBase: boolean): World {
  const w = new World();
  // A's user saved C2 over C1 (R1); the save was never sent.
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  // Another device's edit C3 is committed as RB before the copy. A never received it.
  w.commit({ op: "O-RB", rev: "RB", kind: "edit", hash: C3 });
  // The clone: the copied store still binds P to F at the content C1.
  w.ledger.recordClonedStore(D, [{ fileId: F, path: P, baseHash: C1 }]);
  w.ledger.recordClonedQueue(A, D, []);
  w.ledger.recordSeedFile({ device: D, path: P, contentHash: C2 });
  w.ledger.recordVaultRead({ device: D, path: P, contentHash: C2 });
  const base = staleBase ? R1 : rev("RB");
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base,
    contentHash: C2,
  });
  w.commit({ op: "OE", rev: "R9", kind: "edit", hash: C2 });
  w.decide(D, "OE", "edit", "committed", { base, hash: C2, revisions: [rev("R9")] });
  w.acknowledge(D, "OE", "committed", rev("R9"), C2);
  return w;
}

const inv11 = (w: World) => checkInv11(w.state, w.ledger).filter((f) => f.message.includes("OE"));

describe("AUDIT INV-11: a clone's inherited save sent on a base its store never held", () => {
  test("control: named on the cloned store's base R1, the overwrite of RB is reported", () => {
    const found = inv11(world(true));
    assert.deepEqual(
      found.map((f) => f.clause),
      ["differing-revision"],
    );
  });

  test("named on RB (C3), which the cloned store never held, the edit of C2 over C3 is reported", () => {
    const found = inv11(world(false));
    console.log("INV-11 findings for OE:", JSON.stringify(found));
    assert.ok(
      found.length > 0,
      "INV-11 reports nothing: C2 (derived from C1) replaced C3 on a base holding C3",
    );
  });
});
