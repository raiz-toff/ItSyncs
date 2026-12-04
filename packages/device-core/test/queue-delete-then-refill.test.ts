/**
 * A user delete at a path that another file fills before the device checks the path (FR-045,
 * FR-130; owner decision AI of 2026-11-24, seed 982).
 *
 * A delete event followed, in the device's own event order, by a user's rename that puts a file at
 * the path is a real delete of what was there when it arrived. The file that arrived is recorded
 * under its own event. A delete followed only by a save at the same path is the same file saved
 * again, the way editors save (FR-130, owner decision of 2026-11-22), and a delete event with no
 * later event at the path whose check finds a file is still not a delete.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { C2, C3, hashOf, path, Rig, text } from "./harness.js";

const N_MD = path("notes/n.md");
const M_MD = path("notes/m.md");
const Z_MD = path("notes/z.md");

/** A device with a queued, unsent create of N and of M. */
function twoCreates(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(M_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "create"],
  );
  return rig;
}

test("decision AI: a delete of a queued create's file, then a rename onto its path before the check, is the delete of that create", () => {
  const rig = twoCreates();
  const [first] = rig.queue();
  rig.vault.userDelete(N_MD);
  rig.vault.userRename(M_MD, N_MD);
  rig.deliverEvents();
  rig.run();
  const deletes = rig.queue().filter((q) => q.kind === "delete");
  assert.equal(deletes.length, 1, "the delete of the first create is recorded");
  assert.deepEqual(deletes[0]?.target, { kind: "queued", operationId: first?.operationId });
  assert.ok(
    rig.queue().some((q) => q.kind === "move"),
    "the renamed file is recorded as a move",
  );
});

test("near miss: a delete of a queued create's file, then a new save at its path before the check, is that file saved again (FR-130)", () => {
  const rig = twoCreates();
  const [first] = rig.queue();
  rig.vault.userDelete(N_MD);
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  rig.run();
  assert.equal(rig.queue().filter((q) => q.kind === "delete").length, 0, "no delete is recorded");
  assert.equal(rig.queue().filter((q) => q.kind === "create").length, 2, "and no new create");
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => q.kind === "edit")
      .map((q) => q.target),
    [{ kind: "queued", operationId: first?.operationId }],
    "the save is an edit of the create whose file was there",
  );
});

test("near miss: a delete event with no later event at its path, whose check finds a file, is not a delete (FR-130)", () => {
  const rig = twoCreates();
  rig.step({ kind: "vault-event", event: { kind: "delete", path: N_MD, modifiedMs: 1 } as never });
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "create"],
  );
});

test("near miss: a delete event followed only by an event at another path, whose check finds a file, is not a delete", () => {
  const rig = twoCreates();
  rig.step({ kind: "vault-event", event: { kind: "delete", path: N_MD, modifiedMs: 1 } as never });
  rig.vault.userSave(Z_MD, text(C2));
  rig.deliverEvents();
  rig.run();
  assert.equal(rig.queue().filter((q) => q.kind === "delete").length, 0);
  assert.equal(hashOf(C2) !== hashOf(C3), true);
});
