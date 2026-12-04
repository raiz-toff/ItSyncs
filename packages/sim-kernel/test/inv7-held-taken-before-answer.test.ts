/**
 * INV-7 `held-vanished` when the user took the file away before the `held-local` answer came (seed
 * 4506 at 68 actions, device A). A reconcile offers the file at HELD; the user moves the folder it
 * stands in while the offer is on its way; the server answers `held-local` for the path. The file had
 * left the path by the user's own move, as after a move made once the item is held (seed 876).
 *
 * Still reported: a file that left with no user action, a user move of another version from the path,
 * a move on another device, and a file the user put back at the path before the answer.
 *
 * Seed 5406 at 170 actions, device A: after moving the offered file away the user moved another file,
 * with other bytes, to the path before the answer. That is not the held file put back. Still reported:
 * a file moved there that holds the item's bytes, and other bytes moved there when the user never took
 * the offered file away.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/index.js";
import { A, B, C2, C3, C4, op, path, World } from "./invariant-fixtures.js";

const HELD = path("held.md");
const AWAY = path("archive/held.md");

function save(w: World, at: VaultPath, hash: ContentHash, device: DeviceId = A): void {
  w.ledger.recordUserSave({
    device,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function move(w: World, from: VaultPath, to: VaultPath, device: DeviceId = A): void {
  w.ledger.recordUserMove({ device, fromPath: from, toPath: to, leavesSyncedSet: false });
}

/** A read C2 at HELD and offered it. `meanwhile` happens before the server holds it. */
function offered(meanwhile: (w: World) => void, beforeOffer?: (w: World) => void): World {
  const w = new World();
  w.state.quiescent = false;
  beforeOffer?.(w);
  save(w, HELD, C2);
  w.ledger.recordVaultRead({ device: A, path: HELD, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O2"),
    kind: "reconcile-offer",
    file: null,
    path: HELD,
    base: null,
    contentHash: C2,
  });
  meanwhile(w);
  w.heldItem(A, "O2", HELD, C2);
  const files = w.dev(A).files.filter((f) => f.path !== HELD);
  w.dev(A).files = [...files, { path: AWAY, contentHash: C2 }];
  return w;
}

function vanished(w: World): boolean {
  return checkInv7(w.state, w.ledger).some((f) => f.clause === "held-vanished");
}

test("the user moved the offered file away before the answer: it did not vanish", () => {
  assert.equal(vanished(offered((w) => move(w, HELD, AWAY))), false);
});

test("the user deleted the offered file before the answer: it did not vanish", () => {
  const w = offered((x) => x.ledger.recordUserDelete({ device: A, path: HELD, localHash: C2 }));
  assert.equal(vanished(w), false);
});

test("the content is still owed where the user put it", () => {
  const w = offered((x) => move(x, HELD, AWAY));
  w.dev(A).items = [];
  w.state.quiescent = true;
  assert.ok(checkInv7(w.state, w.ledger).some((f) => f.clause === "latest-at-quiescence"));
});

test("near miss: the file left the path with no user action", () => {
  assert.equal(vanished(offered(() => {})), true);
});

test("near miss: the user moved an earlier file away from the path before saving this one", () => {
  const w = offered(
    () => {},
    (x) => {
      save(x, HELD, C3);
      move(x, HELD, path("daily/old.md"));
    },
  );
  assert.equal(vanished(w), true);
});

test("near miss: the move was made on another device", () => {
  const w = offered((x) => {
    save(x, HELD, C2, B);
    move(x, HELD, AWAY, B);
  });
  assert.equal(vanished(w), true);
});

test("near miss: the user put a file back at the path before the answer", () => {
  const w = offered((x) => {
    move(x, HELD, AWAY);
    move(x, AWAY, HELD);
  });
  assert.equal(vanished(w), true);
});

const OTHER = path("archive/other.md");

test("another file with other bytes moved to the path before the answer is not the held file put back", () => {
  const w = offered(
    (x) => {
      move(x, HELD, AWAY);
      move(x, OTHER, HELD);
    },
    (x) => save(x, OTHER, C4),
  );
  w.dev(A).files = [...w.dev(A).files, { path: HELD, contentHash: C4 }];
  assert.equal(vanished(w), false);
});

test("near miss: the file moved to the path before the answer holds the item's bytes", () => {
  const w = offered(
    (x) => {
      move(x, HELD, AWAY);
      move(x, OTHER, HELD);
    },
    (x) => save(x, OTHER, C2),
  );
  assert.equal(vanished(w), true);
});

test("near miss: other bytes moved to the path, the offered file never taken away by the user", () => {
  const w = offered(
    (x) => move(x, OTHER, HELD),
    (x) => save(x, OTHER, C4),
  );
  w.dev(A).files = [...w.dev(A).files, { path: HELD, contentHash: C4 }];
  assert.equal(vanished(w), true);
});
