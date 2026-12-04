/**
 * FR-074 judged when the device took the create up, in the ledger (seed 1390, device C). The user
 * moves F away from P while device A is down, so a later save at P would continue F (decision F). F's
 * delete reaches A first, A binds nothing at P any more, and it queues a create for the save. The file
 * is revived before the server commits that create. The save's server file is a new one.
 *
 * Still reported: the save was made before the delete reached the device, a revival had reached it
 * too, the device queued no create, and it wrote F's content meanwhile.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clauses,
  commitsNew,
  crash,
  delivered,
  inFamily,
  queue,
  REPORTED,
  read,
  restart,
  save,
  sendCreate,
  sendEdit,
  userMove,
  webChange,
} from "./history-kit.js";
import { A, C1, C2, C3, F, file, op, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/b.md");
const G = file("G");

interface Options {
  readonly told?: "before-save" | "after-save";
  readonly revivalToldToo?: boolean;
  readonly queued?: boolean;
  readonly written?: boolean;
}

function world(options: Options = {}): World {
  const w = new World();
  crash(w);
  userMove(w, P, Q);
  restart(w);
  webChange(w, "RD", "delete", F, P);
  const told = options.told ?? "before-save";
  if (told === "before-save") delivered(w, "RD", "delete", F, P);
  const revived = (): void => webChange(w, "RV", "revival", F, P);
  if (options.revivalToldToo) {
    revived();
    delivered(w, "RV", "revival", F, P);
  }
  if (options.written) w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C1 });
  save(w, P, C2, null);
  if (told === "after-save") delivered(w, "RD", "delete", F, P);
  read(w, P, C2);
  if (options.queued ?? true) queue(w, "OC", { path: P }, C2);
  sendCreate(w, "OC", P, C2);
  if (!options.revivalToldToo) revived();
  commitsNew(w, "OC", P, C2, G);
  return w;
}

test("seed 1390: the create is explained, and the user's file at the path goes on as the new one", () => {
  const w = world();
  assert.deepEqual(clauses(w), []);
  assert.ok(inFamily(w, F, G));
  assert.equal(w.ledger.identity.occupant(A, P)?.logical, w.ledger.identity.linkOf(G));
  save(w, P, C3, C2);
  read(w, P, C3);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C3,
    target: { file: G },
  });
  sendEdit(w, "OE", G, C3);
  assert.deepEqual(clauses(w), []);
});

for (const [why, options] of [
  ["the delete reached the device only after the save", { told: "after-save" }],
  ["the revival had reached the device too", { revivalToldToo: true }],
  ["the device queued no create there", { queued: false }],
  ["the device wrote the file's content meanwhile", { written: true }],
] as const) {
  test(`still reported: ${why}`, () => {
    assert.ok(clauses(world(options)).includes(REPORTED));
  });
}
