/**
 * FR-144, FR-045, INV-3: a delete event kept for an open step, received before that step put a
 * file at the path it had found empty, is not the delete of that file. It removed an earlier file,
 * as a delete still waiting in the list did (`forgetEventsAt`), and is marked the same way.
 *
 * A delete is kept only when it is recorded while an intent touching its path waits for its retry
 * timer after an I/O failure. Found while building the state for case R7 of
 * notes/delete-audit.md; the audit does not list it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, QueueItem, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  B_MD,
  binding,
  C1,
  C2,
  C9,
  entry,
  fileId,
  page,
  path,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const X = fileId("X1");
const F2 = fileId("F2");
const P_MD = path("notes/p.md");
const R_MD = path("notes/r.md");

const isApply = (effect: DeviceEffect) => effect.kind === "vault-apply";
const checksAt = (at: VaultPath) => (effect: DeviceEffect) =>
  effect.kind === "vault-hash" && effect.path === at;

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

/**
 * The first application of the pulled entry fails with an I/O error, and while its intent waits
 * the user saves and deletes a file of their own at notes/p.md: that delete is kept.
 */
function keptWhileWaiting(rig: Rig, pulled: ReturnType<typeof entry>): void {
  rig.boot();
  const apply = rig.input({ kind: "response", response: page(rig.counter(), [pulled]) }, isApply);
  assert.ok(apply !== null && apply.kind === "vault-apply");
  rig.vault.failNextApply(apply.intent.intentId);
  rig.run();
  assert.equal(rig.snapshot().intents.length, 1, "the failed step stays recorded");
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userDelete(P_MD);
  rig.deliverEvents();
  assert.deepEqual(rig.state.kept, [P_MD], "the delete is kept for the step open at its path");
}

/** Server file X, new to the device, is to be written at notes/p.md. */
function writeWaiting(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  keptWhileWaiting(rig, entry({ seq: 101, file: X, path: P_MD, content: C2, kind: "create" }));
  return rig;
}

/** F2, held at notes/b.md, is to be moved to notes/p.md. */
function moveWaiting(): Rig {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]);
  const moved = { ...entry({ seq: 101, file: F2, path: P_MD, changes: ["path"] }), kind: "move" };
  keptWhileWaiting(rig, moved as ReturnType<typeof entry>);
  return rig;
}

test("FR-144, INV-3: a delete kept from before a pulled write landed at its path is not the delete of the written file", () => {
  const rig = writeWaiting();
  const check = rig.input({ kind: "timer", purpose: "retry" }, checksAt(P_MD));
  assert.ok(check !== null, "the write landed, and the kept delete is put back and checked");
  assert.equal(rig.read(P_MD), C2);
  // The user renames X away before the check reads the path.
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, X), ["move"], "X was only renamed, and that move is sent");
  assert.equal(rig.bindingOf(X)?.path, R_MD);
});

test("FR-144, INV-3: a delete kept from before a pulled move brought a file to its path is not the delete of the moved file", () => {
  const rig = moveWaiting();
  const check = rig.input({ kind: "timer", purpose: "retry" }, checksAt(P_MD));
  assert.ok(check !== null, "the move landed, and the kept delete is put back and checked");
  assert.equal(rig.read(P_MD), C1);
  // The user renames F2 away before the check reads the path.
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["move"], "F2 was only renamed, and that move is sent");
  assert.equal(rig.bindingOf(F2)?.path, R_MD);
});

// Near misses.

test("near miss (FR-144): with the written file left where it is, the kept delete deletes nothing", () => {
  const rig = writeWaiting();
  rig.input({ kind: "timer", purpose: "retry" });
  finish(rig);
  assert.equal(rig.read(P_MD), C2);
  assert.deepEqual(kindsOn(rig, X), []);
  assert.deepEqual(rig.state.kept, []);
});

test("near miss (FR-144, FR-045): the user's delete of the moved file after it arrived is still queued", () => {
  const rig = moveWaiting();
  rig.input({ kind: "timer", purpose: "retry" });
  finish(rig);
  assert.equal(rig.read(P_MD), C1);
  rig.vault.userDelete(P_MD);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["delete"]);
});
