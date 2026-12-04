/**
 * INV-7 `held-vanished` after the user moves a held file away (seed 876 at 39 actions, device A;
 * seed 336). A held-local cause (data-model 3.5) keeps the local file at its path, and ends on the
 * user's later save of other content there or delete of it. The user moving the file away from that
 * path ends it as well: the file is gone from the path because the user took it, and the device
 * moves with it. The content stays owed where the user put it: the file is then the user's latest
 * version at its new path, and no cause covers that path, so INV-7 `latest-at-quiescence` still
 * reports it when it never reaches the server.
 *
 * Still reported: a held file that left its path with no user move, a user move of another path, and
 * a move made before the item was held.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/index.js";
import { A, C2, path, World } from "./invariant-fixtures.js";

const HELD = path("held.md");
const AWAY = path("archive/held.md");
const ELSEWHERE = path("daily/other.md");

function saved(w: World, at: typeof HELD, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function relocate(w: World, from: typeof HELD, to: typeof HELD): void {
  const local = w.dev(A).files.find((f) => f.path === from);
  assert.ok(local);
  local.path = to;
}

function clauses(w: World): string[] {
  return checkInv7(w.state, w.ledger).map((finding) => finding.clause);
}

function heldAt(): World {
  const w = new World();
  w.state.quiescent = false;
  saved(w, HELD, C2);
  w.heldItem(A, "O2", HELD, C2);
  return w;
}

test("a held file the user moved away is not vanished", () => {
  const w = heldAt();
  w.ledger.recordUserMove({ device: A, fromPath: HELD, toPath: AWAY, leavesSyncedSet: false });
  relocate(w, HELD, AWAY);
  assert.deepEqual(clauses(w), []);
});

test("the moved file is still owed: at quiescence its content must reach the server", () => {
  const w = heldAt();
  w.ledger.recordUserMove({ device: A, fromPath: HELD, toPath: AWAY, leavesSyncedSet: false });
  relocate(w, HELD, AWAY);
  w.dev(A).items = [];
  w.state.quiescent = true;
  assert.ok(
    clauses(w).includes("latest-at-quiescence"),
    `expected latest-at-quiescence, got ${JSON.stringify(clauses(w))}`,
  );
});

test("near miss: a held file that left its path with no user move is vanished", () => {
  const w = heldAt();
  relocate(w, HELD, AWAY);
  assert.ok(clauses(w).includes("held-vanished"), JSON.stringify(clauses(w)));
});

test("near miss: a user move of a file from another path does not end the cause", () => {
  const w = heldAt();
  saved(w, ELSEWHERE, C2);
  w.ledger.recordUserMove({
    device: A,
    fromPath: ELSEWHERE,
    toPath: path("daily/moved.md"),
    leavesSyncedSet: false,
  });
  relocate(w, HELD, AWAY);
  assert.ok(clauses(w).includes("held-vanished"), JSON.stringify(clauses(w)));
});

test("near miss: a user move made before the item was held does not end the cause", () => {
  const w = new World();
  w.state.quiescent = false;
  saved(w, ELSEWHERE, C2);
  w.ledger.recordUserMove({ device: A, fromPath: HELD, toPath: ELSEWHERE, leavesSyncedSet: false });
  saved(w, HELD, C2);
  w.heldItem(A, "O2", HELD, C2);
  relocate(w, HELD, AWAY);
  assert.ok(clauses(w).includes("held-vanished"), JSON.stringify(clauses(w)));
});
