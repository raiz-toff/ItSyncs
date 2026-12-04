/**
 * A delete event at the path of a bound file the device already knows it holds no local file for
 * says nothing about that file (FR-045, FR-119; owner decision F of 2026-11-22: keep it safe).
 *
 * Seeds 400 and 182: F went missing while the device was down, so F has a missing item and no
 * delete was inferred. The user then saved a new file at F's path and deleted it before the device
 * recorded either. Seed 690: the device wrote another server file at the missing file's path and
 * removed it again when that file's delete arrived; the vault reported the removal. In both the
 * device queued a delete of F, a file the user never deleted, and the server committed it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId } from "@obsidockd/protocol";
import { A_MD, binding, C1, C2, C3, F1, fileId, Rig, text } from "./harness.js";

const F2 = fileId("F2");

/** F is bound at notes/a.md and its local file vanished while the device was down. */
function missingWhileDown(): Rig {
  const rig = Rig.synced();
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.ready();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  assert.deepEqual(rig.queue(), [], "no delete is inferred for a missing file");
  return rig;
}

test("FR-045, FR-119: a file saved and deleted at a missing file's path, both unrecorded, deletes nothing", () => {
  const rig = missingWhileDown();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    [],
    "the missing file is not deleted on the server",
  );
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  assert.equal(rig.bindingOf(F1)?.tombstone ?? false, false);
});

test("FR-045, FR-119: a lone delete event at a missing file's path deletes nothing", () => {
  const rig = missingWhileDown();
  rig.step({ kind: "vault-event", event: { kind: "delete", path: A_MD, modifiedMs: 5 as never } });
  rig.run();
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
});

// Near misses: the device still takes in every delete of a file it held.
test("FR-045: the user's delete of a held file is still queued", () => {
  const rig = Rig.synced().ready();
  assert.equal(rig.read(A_MD), C1);
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const [item] = rig.queue();
  assert.equal(item?.kind, "delete");
  assert.deepEqual(item?.target, { kind: "file", file: F1 });
});

test("FR-045: a held file edited and then deleted is still deleted, after its edit", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["edit", "delete"],
  );
});

// Seed 370: the user deleted a held file while the device ran, and the device noticed the file
// gone, and recorded a missing item, before it handled the delete event already waiting. The
// item is younger than the event, so the event is the user's delete of that file.
test("FR-045: a delete event that arrived before the file was found missing still deletes it", () => {
  const rig = Rig.synced();
  rig.boot((effect) => effect.kind === "vault-list");
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  rig.answerPulls();
  const [item] = rig.queue();
  assert.equal(item?.kind, "delete", "the user's delete is taken in");
  assert.deepEqual(item?.target, { kind: "file", file: F1 });
});

/** F1 and F2 are bound at notes/a.md, and F2 is recorded missing there. */
function besideMissing(): Rig {
  const rig = new Rig();
  const at = (file: FileId, localOrder: number) =>
    binding({ fileId: file, path: A_MD, localOrder: localOrder as never });
  rig.seed([at(F1, 2), at(F2, 1)]);
  rig.store.commit({ putMissing: [{ fileId: F2, path: A_MD, holdId: null }] });
  rig.vault.seedFile(A_MD, text(C1));
  rig.boot((effect) => effect.kind === "vault-list");
  return rig;
}

// Seed 3320: the note named the path, so the file found missing after the event was taken for absent.
test("FR-045: a delete event arriving beside another file's missing item deletes the file found missing since", () => {
  const rig = besideMissing();
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  rig.answerPulls();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["delete", { kind: "file", file: F1 }]],
  );
});

test("near miss: with no delete event both are missing and nothing is deleted", () => {
  const rig = besideMissing();
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.run();
  assert.deepEqual(rig.queue(), []);
});

test("seed 3320: with the older missing file holding the path by the rows, the file found missing since is the one deleted", () => {
  const rig = new Rig();
  const at = (file: FileId, localOrder: number) =>
    binding({ fileId: file, path: A_MD, localOrder: localOrder as never });
  rig.seed([at(F1, 2), at(F2, 1)]);
  rig.store.commit({ putMissing: [{ fileId: F2, path: A_MD, holdId: null }] });
  rig.vault.seedFile(A_MD, text(C1));
  rig.ready();
  // The order says F2 was put there last, as a store written before the order was kept may leave it.
  const { store } = rig.state;
  assert.ok(store !== null);
  const bindings = store.bindings.map((b) =>
    b.fileId === F2 ? { ...b, localOrder: 9 as never } : b,
  );
  rig.input({ kind: "connection-lost" });
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  rig.state = { ...rig.state, store: { ...store, bindings } };
  const [event] = rig.vault.takeEvents();
  assert.ok(event !== undefined);
  const check = rig.input({ kind: "vault-event", event }, (effect) => effect.kind === "vault-hash");
  assert.ok(check !== null);
  const item = { fileId: F1, path: A_MD, holdId: null };
  rig.store.commit({ putMissing: [item] });
  const now = rig.state.store;
  assert.ok(now !== null);
  rig.state = { ...rig.state, store: { ...now, missing: [...now.missing, item] } };
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["delete", { kind: "file", file: F1 }]],
  );
});
