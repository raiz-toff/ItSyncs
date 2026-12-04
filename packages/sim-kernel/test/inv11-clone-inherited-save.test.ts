/**
 * INV-11 and the save of a clone's inherited file (decision AW, seed 636 at 238 actions, device D).
 * The harness cloned A onto D: D's vault holds A's file at P with A's bytes, while the copied store
 * binds P to the server file at an older revision. The ledger records the file as new work (the
 * store does not hold those bytes) with no content it was derived from, since the clone's file is
 * A's version and no save of D's own. D's startup scan sends it as an edit of the file its store
 * binds, on that base. The change is read as derived from the content the cloned store's file held:
 * the content of a base revision of that file, at that path, that the server had committed before
 * the copy.
 *
 * Still reported: the same edit from a device that is no clone, one on a base committed after the
 * copy, and one on a base at another path.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C1, C2, C3, F, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const Q = path("archive/a.md");

interface Options {
  /** Whether D is recorded as a clone of A; without it D is seeded on its own. */
  readonly clone?: boolean;
  /** A revision of F committed before the copy, at Q, that the edit names as its base. */
  readonly baseAtOtherPath?: boolean;
  /** A revision of F committed after the copy that the edit names as its base. */
  readonly baseAfterCopy?: boolean;
}

function world(options: Options = {}): World {
  const w = new World();
  // A holds C2 at P while the server's file is at C1, as when A applied another file's bytes.
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  let base = R1;
  if (options.baseAtOtherPath) {
    w.commit({ op: "O-RM", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
    base = rev("RM");
  }
  if (options.clone ?? true) {
    w.ledger.recordClonedStore(D, [
      { fileId: F, path: options.baseAtOtherPath ? Q : P, baseHash: C1 },
    ]);
    w.ledger.recordClonedQueue(A, D, []);
  }
  w.ledger.recordSeedFile({ device: D, path: P, contentHash: C2 });
  if (options.baseAfterCopy) {
    w.commit({ op: "O-RN", rev: "RN", kind: "edit", hash: C3 });
    base = rev("RN");
  }
  w.ledger.recordVaultRead({ device: D, path: P, contentHash: C2 });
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

const inv11 = (w: World) =>
  checkInv11(w.state, w.ledger)
    .filter((f) => f.message.includes("OE"))
    .map((f) => f.clause);

describe("INV-11: a clone's save of its inherited file, sent on the cloned store's base", () => {
  test("seed 636: the change is derived from the content its cloned binding held", () => {
    assert.deepEqual(inv11(world()), []);
  });
});

describe("INV-11 near misses: the same edit stays reported", () => {
  test("the device is no clone of the device that held the bytes", () => {
    assert.deepEqual(inv11(world({ clone: false })), ["unknown-derivation"]);
  });

  test("the base was committed after the copy", () => {
    assert.deepEqual(inv11(world({ baseAfterCopy: true })), ["unknown-derivation"]);
  });

  test("the base lies at another path than the file the clone holds", () => {
    assert.deepEqual(inv11(world({ baseAtOtherPath: true })), ["unknown-derivation"]);
  });
});
