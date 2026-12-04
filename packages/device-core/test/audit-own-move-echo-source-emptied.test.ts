/**
 * AUDIT (notes/delete-audit.md, case R6). EXPECTED TO FAIL: the first test shows a fault; the
 * second is the direction of error that sends nothing wrong and is recorded for completeness.
 *
 * R6, FR-130, FR-144: the rename echo of a move the device applied itself reaches the core when a
 * later step of the device filled the move's source again. The core drops it only while the
 * source is still filled at its check (`onRenameChecked`). When the user has renamed the file the
 * device wrote at the source before that check, the source is empty, and the device's own echo is
 * recorded as the user's move of that file onto the path of the file the device moved.
 *
 * Second test: an applied removal is matched to the next delete event at its path, with no limit
 * in time (`ownRemoves`). When the platform never delivers that echo, the user's later delete of
 * another file at the path is taken for it and dropped.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, QueueItem, VaultPath } from "@obsidockd/protocol";
import { A_MD, C2, entry, F1, fileId, page, path, Rig, serveContents } from "./harness.js";

const G = fileId("G");
const Q_MD = path("notes/q.md");
const X_MD = path("notes/x.md");

function moveOf(seq: number, file: FileId, to: VaultPath) {
  return { ...entry({ seq, file, path: to, changes: ["path"] }), kind: "move" as const };
}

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

test("FR-130 (audit R6): the echo of the device's own move, checked after the user renamed the file written at its source, is not a user move", () => {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R102", C2]]));
  rig.boot();
  rig.vault.holdEchoes();
  // One page: another device moved F1 away and made G at F1's old path.
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      moveOf(101, F1, Q_MD),
      { ...entry({ seq: 102, file: G, path: A_MD, content: C2 }), kind: "create" as const },
    ]),
  });
  assert.equal(rig.bindingOf(F1)?.path, Q_MD);
  assert.equal(rig.bindingOf(G)?.path, A_MD);
  // The echoes arrive late, with the source filled by G; the user then renames G.
  rig.vault.releaseEchoes();
  arrive(rig);
  rig.vault.userRename(A_MD, X_MD);
  arrive(rig);
  rig.run();
  const wrong = rig
    .queue()
    .filter((q) => q.kind === "move" && q.target.kind === "members")
    .filter((q) => q.target.kind === "members" && q.target.members.some((m) => m.toPath === Q_MD));
  assert.deepEqual(wrong, [], "no move onto F1's path: the user moved nothing there");
  assert.equal(rig.bindingOf(G)?.path, X_MD, "G is bound where the user put it");
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => names(q, G))
      .map((q) => q.kind),
    ["move"],
    "the user's one rename of G, and no edit of G with F1's bytes",
  );
});
