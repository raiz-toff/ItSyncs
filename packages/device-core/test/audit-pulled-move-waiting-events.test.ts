/**
 * AUDIT (notes/delete-audit.md, cases R3, R4, R5). EXPECTED TO FAIL: every test in this file
 * shows a fault.
 *
 * A pulled WRITE that puts a file at a path rewrites the vault events already waiting there
 * (`forgetEventsAt`: `PendingEvent.spares`, `wrote`, `left`, `vacated`), because those events are
 * about what stood at the path before. A pulled MOVE does none of this (`forgetEventsOfLeftFile`
 * returns at once unless the intent is a write), and `takeKept` takes any waiting delete event at
 * an intent's source for the delete of the intent's file, whichever file the event was about.
 *
 * Events wait in two ways: they arrive between the decision of an entry and its `vault-apply`
 * (short), or the device is told its selective-sync rules changed while a page is being applied,
 * and every event received after that waits until the page is done and the rules are read again
 * (as long as the rest of the page takes).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, QueueItem, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  binding,
  C3,
  C9,
  entry,
  F1,
  fileId,
  page,
  path,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const B_MD = path("notes/b.md");
const P_MD = path("notes/p.md");
const Q_MD = path("notes/q.md");
const R_MD = path("notes/r.md");

const isApply = (effect: DeviceEffect) => effect.kind === "vault-apply";
const isTransfer = (effect: DeviceEffect) => effect.kind === "transfer";

/** Another device's move of `file` to `to`, content unchanged, as entry `seq`. */
function moveOf(seq: number, file: FileId, to: VaultPath) {
  return { ...entry({ seq, file, path: to, changes: ["path"] }), kind: "move" as const };
}

/** Vault events reach the core's list while its current work is still open. */
function arrive(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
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

test("FR-144, INV-3 (audit R3): a waiting delete of another file at the source of a pulled move is not the delete of the moved file", () => {
  const rig = Rig.synced();
  rig.boot();
  const apply = rig.input(
    { kind: "response", response: page(rig.counter(), [moveOf(101, F1, Q_MD)]) },
    isApply,
  );
  assert.ok(apply !== null && apply.kind === "vault-apply");
  assert.equal(apply.intent.action, "move");
  // The user renames F1 away, then saves and deletes another file at F1's old path.
  rig.vault.userRename(A_MD, R_MD);
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.userDelete(A_MD);
  arrive(rig);
  rig.run();
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(
    kindsOn(rig, F1).filter((k) => k === "delete"),
    [],
    "the user renamed F1 and deleted another file: F1 was never deleted",
  );
});

test("FR-045, FR-136 (audit R4): a waiting delete of an earlier file at the target of a pulled move is not the delete of the file moved there", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]);
  rig.boot();
  const apply = rig.input(
    { kind: "response", response: page(rig.counter(), [moveOf(101, F2, P_MD)]) },
    isApply,
  );
  assert.ok(apply !== null && apply.kind === "vault-apply");
  // The user saved and deleted a file of their own at the path before the move was applied.
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userDelete(P_MD);
  arrive(rig);
  const result = rig.perform(apply);
  // F2 now stands at the path, and the user renames it before the waiting events are handled.
  rig.vault.userRename(P_MD, R_MD);
  rig.open = null;
  rig.step({ kind: "effect-result", id: apply.id, result });
  arrive(rig);
  rig.run();
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(
    kindsOn(rig, F2).filter((k) => k === "delete"),
    [],
    "the delete event removed the user's earlier file: F2 was only renamed",
  );
});

test("FR-136, FR-018 (audit R5): a waiting rename of a new file from the target of a pulled move is not a move of the file moved there", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]);
  rig.boot();
  const apply = rig.input(
    { kind: "response", response: page(rig.counter(), [moveOf(101, F2, P_MD)]) },
    isApply,
  );
  assert.ok(apply !== null && apply.kind === "vault-apply");
  // The user makes a new file at the path and renames it, before the move is applied.
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  rig.run();
  rig.deliverEvents();
  rig.run();
  assert.equal(
    rig.read(P_MD) !== null,
    true,
    "F2's local file is at the path the server moved it to",
  );
  assert.deepEqual(
    kindsOn(rig, F2),
    [],
    "the user never moved or edited F2: the renamed file is a new file",
  );
  assert.equal(rig.bindingOf(F2)?.path, P_MD, "F2 stays bound where its local file is");
});

test("FR-136, FR-018 (audit R5): the same while the device waits to read changed selective-sync rules, across entries of one page", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]);
  rig.respondTransfer = serveContents(new Map([["R101", C3]]));
  rig.boot();
  const transfer = rig.input(
    {
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, file: F1, path: A_MD, content: C3 }),
        moveOf(102, F2, P_MD),
      ]),
    },
    isTransfer,
  );
  assert.ok(transfer !== null, "the first entry is downloading");
  // The rules are reported changed (their content need not change): later events wait.
  rig.step({ kind: "selective-sync-changed" });
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  rig.run();
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(
    kindsOn(rig, F2),
    [],
    "the user never moved or edited F2: the renamed file is a new file",
  );
  assert.equal(rig.bindingOf(F2)?.path, P_MD, "F2 stays bound where its local file is");
});
