/**
 * FR-119 for a missing file the server moved while it was missing, when later entries moved it on
 * (seeds 1573, device B, and 2614, device A). The device's missing item for F followed a delivered
 * move to Q. Later entries naming another path were delivered too, but the item never went there:
 * the device crashed first, or a file it keeps stood there. While it is down the user saves a new
 * file at Q, and the startup scan takes it for F returning. Still a new file: the item was put at
 * another path since (`ghost-missing-moved-returns`), and no delivery since F left named Q.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, F, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const R = path("daily/b.md");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

interface Shape {
  readonly namesQ?: boolean;
  readonly itemMovedOn?: boolean;
}

function shape({ namesQ = true, itemMovedOn = false }: Shape = {}): World {
  const w = new World();
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  w.ledger.noteMissingItem(A, F, P);
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  w.commit({ op: "ON", rev: "RN", kind: "move", hash: C1, path: R, origin: "web" });
  if (namesQ) w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: Q });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RN"), path: R });
  if (itemMovedOn) w.ledger.noteMissingItem(A, F, R);
  w.ledger.noteMissingItem(A, F, Q);
  crash(w);
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  restart(w);
  return w;
}

test("the item followed the earlier delivery and no later one: the save is the missing file returning", () => {
  const w = shape();
  assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
  assert.equal(w.ledger.identity.occupant(A, Q)?.logical, w.ledger.identity.linkOf(F));
});

test("near miss: the device had put the item at another path since that delivery", () => {
  assert.equal(shape({ itemMovedOn: true }).ledger.noteMissingFileReturned(A, F), false);
});

test("near miss: no delivery named the path", () => {
  assert.equal(shape({ namesQ: false }).ledger.noteMissingFileReturned(A, F), false);
});
