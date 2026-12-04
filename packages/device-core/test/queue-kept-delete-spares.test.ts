/**
 * FR-045, FR-144, INV-3: a delete event marked as sparing a file (`PendingEvent.spares`) keeps the
 * mark while it is kept for an open intent and when it is put back (notes/delete-audit.md, case
 * R7). The device put the spared file at the path after the event had reached the core, so the
 * event removed an earlier file and is never the delete of the spared one, kept or not.
 *
 * The state needs a marked delete that is recorded while an intent touching its path waits for its
 * retry timer: the delete waits past the write that marks it because the device was told its
 * selective-sync rules changed, and the next entry's write at the same path fails with an I/O
 * error, so its intent stays open when the delete is at last recorded.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, QueueItem } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { C2, C3, C9, entry, fileId, page, path, Rig, serveContents, text } from "./harness.js";

const X = fileId("X1");
const P_MD = path("notes/p.md");
const R_MD = path("notes/r.md");

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;
const isApply = isKind("vault-apply");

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
 * Server file X is written at notes/p.md over the waiting delete of a file the user had saved and
 * deleted there, so the delete is marked as sparing X. The next entry's write of X fails with an
 * I/O error and waits for its retry, and the marked delete is kept for it.
 */
function sparedDeleteKept(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(
    new Map([
      ["R101", C2],
      ["R102", C3],
    ]),
  );
  rig.boot();
  const created = entry({ seq: 101, file: X, path: P_MD, content: C2, kind: "create" });
  const edited = entry({ seq: 102, file: X, path: P_MD, content: C3 });
  const download = rig.input(
    { kind: "response", response: page(rig.counter(), [created, edited]) },
    isKind("transfer"),
  );
  assert.ok(download !== null, "X is downloading");
  // The rules are reported changed (their content need not change): later events wait.
  rig.step({ kind: "selective-sync-changed" });
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userDelete(P_MD);
  arrive(rig);
  const first = rig.run(isApply);
  assert.ok(first !== null && first.kind === "vault-apply");
  rig.open = null;
  rig.step({ kind: "effect-result", id: first.id, result: rig.perform(first) });
  assert.deepEqual(
    rig.state.events.map(({ mark, ...event }) => event),
    [{ kind: "delete", path: P_MD, spares: [X] }],
    "the waiting delete is marked as not the delete of X",
  );
  const second = rig.run(isApply);
  assert.ok(second !== null && second.kind === "vault-apply");
  assert.equal(second.intent.path, P_MD);
  rig.vault.failNextApply(second.intent.intentId);
  rig.run();
  assert.equal(rig.read(P_MD), C2, "X's first content is at the path");
  assert.equal(rig.snapshot().intents.length, 1, "the failed write stays recorded");
  assert.deepEqual(rig.state.events, [], "the delete was recorded once the rules were read");
  assert.deepEqual(rig.state.kept, [P_MD], "and is kept for the write still open at its path");
  return rig;
}

test("FR-144, INV-3 (audit R7): a kept delete marked as sparing a file is not that file's delete when the open step finds the file gone", () => {
  const rig = sparedDeleteKept();
  // The retry is handed to the vault, and the user renames X away before it is applied.
  const retry = rig.input({ kind: "timer", purpose: "retry" }, isApply);
  assert.ok(retry !== null && retry.kind === "vault-apply");
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, X), ["move"], "X was only renamed, and that move is sent");
  assert.equal(rig.bindingOf(X)?.path, R_MD);
  assert.deepEqual(rig.state.kept, []);
});

test("FR-045, INV-3 (audit R7): a kept delete marked as sparing a file is put back with its mark", () => {
  const rig = sparedDeleteKept();
  // The retry succeeds, and the kept delete is put back and checked.
  const check = rig.input(
    { kind: "timer", purpose: "retry" },
    (effect) => effect.kind === "vault-hash" && effect.path === P_MD,
  );
  assert.ok(check !== null, "the delete that was kept is being checked");
  assert.equal(rig.read(P_MD), C3, "the retried write landed");
  // The user renames X away before the check reads the path.
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, X), ["move"], "X was only renamed, and that move is sent");
  assert.equal(rig.bindingOf(X)?.path, R_MD);
});

test("near miss (FR-144, audit R7): a user's delete of the file itself, kept for the open step, is still its delete", () => {
  const rig = sparedDeleteKept();
  // The user deletes X while the failed write waits: this delete is kept at the same path.
  rig.vault.userDelete(P_MD);
  rig.deliverEvents();
  assert.deepEqual(rig.state.kept, [P_MD]);
  rig.input({ kind: "timer", purpose: "retry" });
  finish(rig);
  assert.deepEqual(kindsOn(rig, X), ["delete"], "the second delete at the path removed X");
});

test("near miss (FR-144, audit R7): a spared delete kept for a step that then succeeds deletes nothing", () => {
  const rig = sparedDeleteKept();
  rig.input({ kind: "timer", purpose: "retry" });
  finish(rig);
  assert.equal(rig.read(P_MD), C3);
  assert.deepEqual(kindsOn(rig, X), []);
  assert.deepEqual(rig.state.kept, []);
});
