/**
 * Decision AD with F (user-choices seed 530). F's local file left P on device A by a user move A never took
 * in, and A then durably took in a delete of F, which ended its binding. A crash dropped the waiting
 * event, and a file the user had at P by then is a new one for A, also after F is revived on the server.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  clauses,
  commitsNew,
  crash,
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
import { A, C2, C3, E1, F, file, P, path, World } from "./invariant-fixtures.js";

const Q = path("daily/a.md");
const N = path("notes/n.md");
const G = file("G");

interface Shape {
  readonly takenIn?: boolean;
  readonly before?: boolean;
  readonly revivalTakenIn?: boolean;
  readonly moved?: boolean;
  readonly edit?: boolean;
}

function world(shape: Shape = {}): World {
  const { takenIn = true, before = false, revivalTakenIn = false } = shape;
  const { moved = false, edit = false } = shape;
  const w = new World();
  const applied = () => {
    const entry = w.state.server.journal.at(-1);
    assert.ok(entry !== undefined);
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: entry.seq });
  };
  const deleted = () => {
    webChange(w, "RD", "delete", F, P);
    if (takenIn) applied();
  };
  if (before) {
    deleted();
    webChange(w, "RV", "revival", F, P);
    applied();
  }
  userMove(w, P, Q);
  if (!before) deleted();
  crash(w);
  if (!before) webChange(w, "RV", "revival", F, P, C3);
  if (revivalTakenIn) applied();
  if (moved) {
    save(w, N, C2, null);
    userMove(w, N, P);
  } else save(w, P, C2, null);
  restart(w);
  read(w, P, C2);
  if (edit) {
    queue(w, "OE", { file: F }, C2);
    sendEdit(w, "OE", F, C2);
    return w;
  }
  queue(w, "OC", { path: P }, C2);
  sendCreate(w, "OC", P, C2);
  commitsNew(w, "OC", P, C2, G);
  return w;
}

describe("a file that left unseen, whose delete the device then took in", () => {
  for (const moved of [false, true]) {
    test(`a file ${moved ? "moved to" : "saved at"} the path is a new one`, () => {
      const w = world({ moved });
      assert.deepEqual(clauses(w), []);
      assert.equal(w.ledger.identity.occupant(A, P)?.logical, w.ledger.identity.linkOf(G));
    });
  }

  for (const [why, shape] of [
    ["the device never took the delete in", { takenIn: false }],
    ["the delete came before the file left, and its revival too", { before: true }],
    ["the device took the revival in as well", { revivalTakenIn: true }],
  ] as [string, Shape][]) {
    for (const moved of [false, true]) {
      test(`still reported: ${why} (${moved ? "moved" : "saved"})`, () => {
        assert.ok(clauses(world({ ...shape, moved })).includes(REPORTED));
      });
    }
  }

  test("still reported: an edit of the deleted file with those bytes", () => {
    assert.notDeepEqual(clauses(world({ edit: true })), []);
    assert.deepEqual(clauses(world({ edit: true, takenIn: false })), [], "unlike one still bound");
  });
});
