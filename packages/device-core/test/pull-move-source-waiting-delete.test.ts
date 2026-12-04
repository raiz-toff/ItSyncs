/**
 * FR-144, INV-3: when a move of the device's own finds its source empty, a delete event that
 * waited at that path is the user's delete of the moved file only when it is about that file
 * (notes/delete-audit.md, case R3). It is not when the waiting events before it show the file had
 * already left the path by the user's own rename, and nothing was renamed back onto the path: the
 * delete then removed a file that came later. It is not either when the event is marked as sparing
 * the file, because the device put the file at the path after the event had reached the core. The
 * file is then recorded missing (FR-119) and the waiting rename is recorded as the user's move.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, QueueItem, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { A_MD, B_MD, binding, C9, entry, F1, fileId, page, path, Rig, text } from "./harness.js";

const F2 = fileId("F2");
const P_MD = path("notes/p.md");
const Q_MD = path("archive/q.md");
const R_MD = path("notes/r.md");

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;
const isApply = isKind("vault-apply");

/** Another device's move of `file` to `to`, content unchanged, as entry `seq`. */
function moveOf(seq: number, file: FileId, to: VaultPath) {
  return { ...entry({ seq, file, path: to, changes: ["path"] }), kind: "move" as const };
}

/** Vault events reach the core's list while its current work is still open. */
function arrive(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

function finish(rig: Rig): void {
  rig.run();
  rig.deliverEvents();
  rig.run();
}

function names(item: QueueItem, file: FileId): boolean {
  const target = item.target;
  if (target.kind === "file") return target.file === file;
  if (target.kind === "members") {
    return target.members.some((m) => m.target.kind === "file" && m.target.file === file);
  }
  return false;
}

const kindsOn = (rig: Rig, file: FileId): string[] =>
  rig
    .queue()
    .filter((q) => names(q, file))
    .map((q) => q.kind);

/** F1 at notes/a.md, with its pulled move to archive/q.md handed to the vault and not applied. */
function moveInFlight(): Rig {
  const rig = Rig.synced();
  rig.boot();
  const apply = rig.input(
    { kind: "response", response: page(rig.counter(), [moveOf(101, F1, Q_MD)]) },
    isApply,
  );
  assert.ok(apply !== null && apply.kind === "vault-apply");
  assert.equal(apply.intent.action, "move");
  return rig;
}

test("FR-144, INV-3 (audit R3): a delete of a later file under the folder the user renamed the moved file away with is not the moved file's delete", () => {
  const rig = moveInFlight();
  // The user renames F1's folder, then saves and deletes another file at F1's old path.
  rig.vault.userRenameFolder(path("notes"), path("old"));
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.userDelete(A_MD);
  arrive(rig);
  finish(rig);
  assert.deepEqual(
    kindsOn(rig, F1).filter((k) => k === "delete"),
    [],
    "the user renamed F1's folder and deleted another file: F1 was never deleted",
  );
  assert.equal(rig.bindingOf(F1)?.path, path("old/a.md"), "F1 is bound where the user took it");
  assert.equal(rig.read(path("old/a.md")) !== null, true);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("FR-144, INV-3 (audit R3): a waiting delete marked as sparing the file a move brought is not that file's delete when its next move finds it gone", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]);
  rig.boot();
  const read = rig.input(
    {
      kind: "response",
      response: page(rig.counter(), [moveOf(101, F2, P_MD), moveOf(102, F2, Q_MD)]),
    },
    isKind("vault-hash"),
  );
  assert.ok(read !== null, "the first move is being decided");
  // The rules are reported changed (their content need not change): later events wait.
  rig.step({ kind: "selective-sync-changed" });
  // The user saved and deleted a file of their own where the first move then puts F2.
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userDelete(P_MD);
  arrive(rig);
  const first = rig.run(isApply);
  assert.ok(first !== null && first.kind === "vault-apply");
  assert.equal(first.intent.toPath, P_MD);
  rig.open = null;
  rig.step({ kind: "effect-result", id: first.id, result: rig.perform(first) });
  const second = rig.run(isApply);
  assert.ok(second !== null && second.kind === "vault-apply");
  assert.equal(second.intent.path, P_MD, "the second move takes F2 on from that path");
  // Before the second move is applied the user renames F2 away.
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["move"], "F2 was only renamed, and that move is sent");
  assert.equal(rig.bindingOf(F2)?.path, R_MD);
  assert.deepEqual(rig.snapshot().missing, []);
});

// Near misses: a delete that is the moved file's is still taken as its delete.

test("near miss (FR-144, SP-380): the user's delete of a file whose pulled move is in flight is that file's delete", () => {
  const rig = moveInFlight();
  rig.vault.userDelete(A_MD);
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F1), ["delete"]);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("near miss (FR-144, FR-119): the user's rename of the file away, with no other event, is a missing item and then the user's move", () => {
  const rig = moveInFlight();
  rig.vault.userRename(A_MD, R_MD);
  arrive(rig);
  const missing = rig.run((effect) => effect.kind === "vault-hash" && effect.path === A_MD);
  assert.ok(missing !== null, "the failed move reads its source again");
  finish(rig);
  const recordedMissing = rig.emitted.some(
    (e) =>
      e.kind === "device-commit" && (e.transaction.putMissing ?? []).some((m) => m.fileId === F1),
  );
  assert.equal(recordedMissing, true, "no delete event waited: the file is recorded missing");
  assert.deepEqual(kindsOn(rig, F1), ["move"], "the waiting rename is the user's move of F1");
  assert.equal(rig.bindingOf(F1)?.path, R_MD);
  assert.deepEqual(rig.snapshot().missing, [], "the rename shows where the file is");
});

test("near miss (FR-144): a file renamed away and back and then deleted is deleted", () => {
  const rig = moveInFlight();
  rig.vault.userRename(A_MD, R_MD);
  rig.vault.userRename(R_MD, A_MD);
  rig.vault.userDelete(A_MD);
  arrive(rig);
  finish(rig);
  assert.deepEqual(
    kindsOn(rig, F1).filter((k) => k === "delete"),
    ["delete"],
    "the file was back at the path when the user deleted it",
  );
});
