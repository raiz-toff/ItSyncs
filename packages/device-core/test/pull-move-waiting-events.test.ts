/**
 * FR-136, FR-018, FR-045: vault events that waited at the path a move of the device's own then
 * brought a file to are about what stood there before, never about the file the move brought
 * (notes/delete-audit.md, cases R4 and R5). The move is a pulled move, or the move an
 * acknowledgement starts when it names another current path (FR-041).
 *
 * An event is known to be from before the move when it had reached the core before the move was
 * handed to the vault, or when the waiting events themselves say so: the move found its target
 * empty, so a file that a waiting event shows created there had left again, and the next waiting
 * event that takes a file away from the path is that file's. Any other event received while the
 * move was in flight may be about the moved file and is recorded as before: the near misses below.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, OperationResult, QueueItem, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect, DeviceEffectResult } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const P_MD = path("notes/p.md");
const R_MD = path("notes/r.md");
const INBOX_P = path("inbox/p.md");
const INBOX_N = path("inbox/n.md");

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

/** The core is told the result of an effect the vault has already performed. */
function tell(rig: Rig, effect: DeviceEffect, result: DeviceEffectResult): void {
  rig.open = null;
  rig.step({ kind: "effect-result", id: effect.id, result });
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

/** The queued creates, as path and content. */
const creates = (rig: Rig): (readonly [VaultPath | null, string | null])[] =>
  rig
    .queue()
    .filter((q) => q.kind === "create")
    .map((q) => [q.target.kind === "path" ? q.target.path : null, q.contentHash] as const);

/** F1 at notes/a.md and F2 at notes/b.md, with the pulled move of F2 to notes/p.md still deciding. */
function decidingMove(to: VaultPath = P_MD): Rig {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]);
  rig.boot();
  const read = rig.input(
    { kind: "response", response: page(rig.counter(), [moveOf(101, F2, to)]) },
    isKind("vault-hash"),
  );
  assert.ok(
    read !== null,
    "the entry is being decided and its move is not handed to the vault yet",
  );
  return rig;
}

/** The same with the move handed to the vault and not yet applied there. */
function moveInFlight(): { rig: Rig; apply: Extract<DeviceEffect, { kind: "vault-apply" }> } {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]);
  rig.boot();
  const apply = rig.input(
    { kind: "response", response: page(rig.counter(), [moveOf(101, F2, P_MD)]) },
    isApply,
  );
  assert.ok(apply !== null && apply.kind === "vault-apply");
  assert.equal(apply.intent.action, "move");
  return { rig, apply };
}

test("FR-136, FR-018 (audit R5): a rename of a new file from a pulled move's target, received before the move was handed to the vault, creates that file and moves nothing", () => {
  const rig = decidingMove();
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  finish(rig);
  assert.equal(rig.read(P_MD), C1, "F2's local file is at the path the server moved it to");
  assert.equal(rig.read(R_MD), C9);
  assert.deepEqual(kindsOn(rig, F2), [], "the user never moved or edited F2");
  assert.equal(rig.bindingOf(F2)?.path, P_MD, "F2 stays bound where its local file is");
  assert.deepEqual(creates(rig), [[R_MD, hashOf(C9)]], "the user's file is a new file");
});

test("FR-045, FR-136 (audit R4): a delete of an earlier file at a pulled move's target, received before the move was handed to the vault, spares the file moved there", () => {
  const rig = decidingMove();
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userDelete(P_MD);
  arrive(rig);
  const apply = rig.run(isApply);
  assert.ok(apply !== null && apply.kind === "vault-apply");
  const result = rig.perform(apply);
  // F2 now stands at the path, and the user renames it before the waiting delete is checked.
  rig.vault.userRename(P_MD, R_MD);
  tell(rig, apply, result);
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["move"], "F2 was only renamed, and that move is sent");
  assert.equal(rig.bindingOf(F2)?.path, R_MD);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("FR-136, FR-018 (audit R5): a waiting rename of the folder that held a pulled move's target does not carry the file moved there", () => {
  const rig = decidingMove(INBOX_P);
  // The user has a file of their own in the folder and renames the folder away.
  rig.vault.userSave(INBOX_N, text(C9));
  rig.vault.userRenameFolder(path("inbox"), path("old"));
  arrive(rig);
  finish(rig);
  assert.equal(rig.read(INBOX_P), C1, "F2's local file is at the path the server moved it to");
  assert.deepEqual(kindsOn(rig, F2), [], "the user never moved F2");
  assert.equal(rig.bindingOf(F2)?.path, INBOX_P);
  const recordedMissing = rig.emitted.some(
    (e) =>
      e.kind === "device-commit" && (e.transaction.putMissing ?? []).some((m) => m.fileId === F2),
  );
  assert.equal(recordedMissing, false, "F2 is never taken for a member that stayed behind");
  assert.deepEqual(rig.snapshot().missing, [], "F2's file is where the device put it");
  assert.deepEqual(creates(rig), [[path("old/n.md"), hashOf(C9)]], "the user's file is a new file");
});

test("FR-136, FR-045: a file created at a pulled move's target before the move was handed to the vault left by the delete received while it was in flight", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]);
  rig.boot();
  // The entry has read both paths and commits its decision: the target was empty.
  const decided = rig.input(
    { kind: "response", response: page(rig.counter(), [moveOf(101, F2, P_MD)]) },
    (e) => e.kind === "device-commit" && (e.transaction.putIntents ?? []).length > 0,
  );
  assert.ok(decided !== null, "the move is recorded and not yet handed to the vault");
  rig.vault.userSave(P_MD, text(C9));
  arrive(rig);
  const apply = rig.run(isApply);
  assert.ok(apply !== null && apply.kind === "vault-apply");
  rig.vault.userDelete(P_MD);
  arrive(rig);
  const result = rig.perform(apply);
  rig.vault.userRename(P_MD, R_MD);
  tell(rig, apply, result);
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["move"], "the delete was of the user's own file");
  assert.equal(rig.bindingOf(F2)?.path, R_MD);
});

test("FR-136, FR-018 (audit R5): a new file created, saved again and renamed at a pulled move's target while the move was in flight is a new file", () => {
  const { rig } = moveInFlight();
  // The vault has not applied the move yet: the user's file stands at the target and leaves it.
  rig.vault.userSave(P_MD, text(C2));
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  finish(rig);
  assert.equal(rig.read(P_MD), C1, "F2's local file is at the path the server moved it to");
  assert.deepEqual(kindsOn(rig, F2), [], "the user never moved or edited F2");
  assert.equal(rig.bindingOf(F2)?.path, P_MD);
  assert.deepEqual(creates(rig), [[R_MD, hashOf(C9)]], "the user's file is a new file");
});

test("near miss (FR-045, audit R4): after a delete of an earlier file received while the move was in flight, the user's delete of the moved file is still queued", () => {
  const { rig, apply } = moveInFlight();
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userDelete(P_MD);
  arrive(rig);
  const result = rig.perform(apply);
  // F2 now stands at the path, and the user deletes it before the first delete is checked.
  rig.vault.userDelete(P_MD);
  tell(rig, apply, result);
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["delete"], "the second delete at the path removed F2");
  assert.deepEqual(creates(rig), []);
});

test("FR-041, FR-136 (audit R5): the same for the move an acknowledgement starts: a waiting rename of a new file from its target is not a move of the acknowledged file", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op !== undefined && op.status === "sent");
  // The edit committed after another device moved F1 to notes/b.md.
  const committed: OperationResult = {
    operationId: op.operationId,
    outcome: "committed",
    revision: rev("R102"),
    contentHash: hashOf(C2),
    position: pos(102),
    file: F1,
    currentPath: B_MD,
  };
  const commit = rig.input(
    { kind: "response", response: pushResult(rig.counter(), [committed], pos(102)) },
    isKind("device-commit"),
  );
  assert.ok(commit !== null, "the acknowledgement is being committed");
  rig.vault.userSave(B_MD, text(C9));
  rig.vault.userRename(B_MD, R_MD);
  arrive(rig);
  finish(rig);
  assert.equal(rig.read(B_MD), C2, "F1's local file followed the acknowledgement");
  assert.equal(rig.read(R_MD), C9);
  assert.deepEqual(kindsOn(rig, F1), [], "the user never moved F1, and its edit is acknowledged");
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.deepEqual(creates(rig), [[R_MD, hashOf(C9)]], "the user's file is a new file");
});

// Near misses: what the user really did to the moved file is still sent.

test("near miss (FR-045): the user's delete of the file a pulled move brought, made after it arrived, is queued", () => {
  const { rig } = moveInFlight();
  finish(rig);
  assert.equal(rig.read(P_MD), C1);
  rig.vault.userDelete(P_MD);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["delete"]);
});

test("near miss (FR-045): the same when the delete event reaches the core before the move's result does", () => {
  const { rig, apply } = moveInFlight();
  const result = rig.perform(apply);
  rig.vault.userDelete(P_MD);
  arrive(rig);
  tell(rig, apply, result);
  finish(rig);
  assert.deepEqual(
    kindsOn(rig, F2),
    ["delete"],
    "a delete with no earlier file at the path is F2's",
  );
});

test("near miss (FR-018): the user's rename of the file a pulled move brought, made after it arrived, is queued as its move", () => {
  const { rig } = moveInFlight();
  finish(rig);
  rig.vault.userRename(P_MD, R_MD);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["move"]);
  assert.equal(rig.bindingOf(F2)?.path, R_MD);
});

test("near miss (FR-018): the same when the rename event reaches the core before the move's result does", () => {
  const { rig, apply } = moveInFlight();
  const result = rig.perform(apply);
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  tell(rig, apply, result);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["move"], "a rename with no earlier file at the path is F2's");
  assert.equal(rig.bindingOf(F2)?.path, R_MD);
  assert.deepEqual(creates(rig), []);
});

test("near miss (FR-018, FR-050): a save and a rename of the moved file, both received before the move's result, are its edit and its move", () => {
  const { rig, apply } = moveInFlight();
  const result = rig.perform(apply);
  // The file is F2's: the vault reports a save over it as a change, never as a new file.
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  tell(rig, apply, result);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2).sort(), ["edit", "move"]);
  assert.equal(rig.bindingOf(F2)?.path, R_MD);
  assert.deepEqual(creates(rig), []);
});

test("near miss (FR-130): the late echo of the pulled move itself is dropped, with events of an earlier file marked at its target", () => {
  const rig = decidingMove();
  rig.vault.holdEchoes();
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userDelete(P_MD);
  arrive(rig);
  finish(rig);
  assert.equal(rig.read(P_MD), C1);
  // The source is filled again before the echo arrives, so the adapter lets the echo through.
  rig.vault.userSave(B_MD, text(C2));
  finish(rig);
  rig.vault.releaseEchoes();
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), [], "the echo is no move of F2");
  assert.equal(rig.bindingOf(F2)?.path, P_MD);
  assert.deepEqual(creates(rig), [[B_MD, hashOf(C2)]], "only the user's new file is recorded");
});
