/**
 * Decision X, FR-119, seed 850 (mixed, 240 actions, device A): the scan marks a queued create's
 * file absent (`QueueItem.foundAbsent`) when a file the device holds from the server is bound at
 * the create's path (`heldOverAbsentCreate`), taking the bytes at the path for that file's. When
 * the scan's own hash of the bytes at the path is the newest content queued under the create, they
 * are the create's own: the file is not absent, whoever else is bound there.
 *
 * Still marked: the bytes at the path are the held file's own (or any content the create never
 * queued), so the create's file is gone.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, C1, C2, C3, F1, hashOf, Rig, text } from "./harness.js";

/** A queued create at A_MD while F1, held from the server, is bound there with no missing item. */
function createOverHeld(): Rig {
  const rig = Rig.synced();
  rig.vault.evict(A_MD);
  rig.ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [create] = rig.queue();
  assert.ok(create?.kind === "create", "decision AA: a create");
  rig.store.commit({ removeMissing: [F1] });
  assert.ok(rig.state.store !== null);
  rig.state = { ...rig.state, store: { ...rig.state.store, missing: [] } };
  return rig;
}

function scanned(rig: Rig): boolean | undefined {
  rig.crash();
  rig.boot();
  rig.answerPulls();
  return rig.queue().find((q) => q.kind === "create")?.foundAbsent;
}

test("seed 850: the bytes at the path are the create's own, so the create is not absent although a held file is bound there", () => {
  const rig = createOverHeld();
  assert.equal(rig.read(A_MD), C2);
  assert.equal(scanned(rig), undefined);
  assert.ok(rig.queue().some((q) => q.kind === "create" && q.contentHash === hashOf(C2)));
});

test("near miss: the bytes at the path are the held file's own and the create's file is gone: still absent", () => {
  const rig = createOverHeld();
  rig.crash();
  rig.vault.userSave(A_MD, text(C1));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  assert.equal(rig.queue().find((q) => q.kind === "create")?.foundAbsent, true);
});

test("near miss: other content the create never queued at the path: still absent", () => {
  const rig = createOverHeld();
  rig.crash();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  assert.equal(rig.queue().find((q) => q.kind === "create")?.foundAbsent, true);
});

test("seed 850 (full length): a save of the path whose event still waits while the scan hashes it is not an absence either", () => {
  const rig = createOverHeld();
  rig.crash();
  rig.boot((effect) => effect.kind === "vault-hash");
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  rig.answerPulls();
  assert.equal(rig.queue().find((q) => q.kind === "create")?.foundAbsent, undefined);
});
