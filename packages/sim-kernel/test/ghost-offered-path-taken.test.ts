/**
 * FR-068 and FR-073 with decision J, in the ledger (seed 2570, device B). A cold-start reconcile of
 * device A offers the user's file at Z and the server commits it there as H. The user saves it again
 * while the reconcile runs. On the server H leaves Z and another file comes to be live there, so a
 * later offer of the same reconcile at Z is answered with a conflict copy of that other file. A ends
 * its binding of H at Z and, after the reconcile, sends what the user saved as a new file.
 *
 * Still reported: no such answer, the offered bytes again, H still live at Z, and a create queued
 * before the reconcile finished.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import {
  clauses,
  commitsCopy,
  commitsNew,
  inFamily,
  queue,
  REPORTED,
  read,
  save,
  sendCreate,
  sendOffer,
  webChange,
} from "./history-kit.js";
import { A, C1, C2, C3, C4, file, path, rev, World } from "./invariant-fixtures.js";

const Z = path("inbox.md");
const Y = path("notes/b.md");
const H = file("H");
const K = file("K");
const M = file("M");
const G = file("G");

interface Options {
  readonly answered?: boolean;
  readonly left?: boolean;
  readonly carried?: ContentHash;
  readonly inside?: boolean;
}

function world(options: Options = {}): World {
  const w = new World();
  save(w, Z, C4, null);
  read(w, Z, C4);
  queue(w, "OQ", { path: Z }, C4);
  save(w, Z, C2, C4);
  w.ledger.recordReconcileStarted(A);
  read(w, Z, C2);
  sendOffer(w, "O1", Z, C2, false);
  commitsNew(w, "O1", Z, C2, H);
  w.acknowledge(A, "O1", "committed", rev("R-O1"), C2);
  const carried = options.carried ?? C3;
  save(w, Z, carried, C2);
  if (options.left ?? true) {
    webChange(w, "RH", "move", H, Y, C2);
    webChange(w, "RK", "create", K, Z, C1);
  }
  if (options.answered ?? true) {
    sendOffer(w, "O2", Z, C4, true);
    commitsCopy(w, "O2", path("inbox-copy.md"), C4, M, K);
  }
  const create = (): void => {
    read(w, Z, carried);
    queue(w, "OC", { path: Z }, carried);
  };
  if (options.inside) create();
  w.ledger.recordReconcileFinished(A);
  if (!options.inside) create();
  if (options.left ?? true) webChange(w, "RX", "delete", K, Z, C1);
  sendCreate(w, "OC", Z, carried);
  commitsNew(w, "OC", Z, carried, G);
  return w;
}

test("seed 2570: the create of the later save is explained, and the user's file goes on as the new one", () => {
  const w = world();
  assert.deepEqual(clauses(w), []);
  assert.ok(inFamily(w, H, G));
  assert.equal(w.ledger.identity.occupant(A, Z)?.logical, w.ledger.identity.linkOf(G));
});

for (const [why, options] of [
  ["no offer of the reconcile was answered with a copy of another file", { answered: false }],
  ["the create carries the offered bytes", { carried: C2 }],
  ["the server file never left the path", { left: false }],
  ["the create was queued before the reconcile finished", { inside: true }],
] as const) {
  test(`still reported: ${why}`, () => {
    assert.ok(clauses(world(options)).includes(REPORTED));
  });
}
