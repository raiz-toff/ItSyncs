/**
 * FR-050 (user-choices seed 590): an acknowledgement gives a file at an excluded path its path in a synced
 * folder, and the local file holds a save made under the rule. Nothing records that save, so the file
 * stayed bound at the old path for ever with no item. The user's file stays as it is, the device's own
 * syncing of it ended (decisions H and M), and the server's file is fetched where the server has it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, VaultPath } from "@obsidockd/protocol";
import {
  A_MD,
  C2,
  C3,
  F1,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const OUT = path("todo-x.md");
const INSIDE = path("notes/x.md");

/** A save waits, a rule excludes notes/, `act` runs there, and the save is acknowledged at `at`. */
function acknowledged(at: VaultPath, act: (rig: Rig) => void): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [first] = rig.lastOps();
  assert.equal(first?.kind, "edit");
  const later: OperationResult = {
    operationId: first.operationId,
    outcome: "retry-later",
    reason: "busy",
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [later], pos(100)) });
  rig.answerPulls();
  rig.capabilities.setRules({ excludedFolders: [path("notes")] });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
  act(rig);
  rig.deliverEvents();
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  const [op] = rig.lastOps();
  assert.equal(op?.kind, "edit");
  rig.respondTransfer = serveContents(new Map(), { revision: rev("V1"), path: at, content: C2 });
  const result: OperationResult = {
    operationId: op.operationId,
    outcome: "committed",
    revision: rev("V1"),
    contentHash: hashOf(C2),
    position: pos(101),
    file: F1,
    currentPath: at,
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result], pos(101)) });
  rig.answerPulls(pos(101));
  return rig;
}

test("user-choices seed 590: the server's file is fetched, and the save made under the rule stays", () => {
  const rig = acknowledged(OUT, (r) => r.vault.userSave(A_MD, text(C3)));
  assert.deepEqual([rig.read(A_MD), rig.read(OUT)], [C3, C2]);
  assert.equal(rig.bindingOf(F1)?.path, OUT);
  assert.equal(rig.queue().length, 0, "nothing under the rule is sent");
});

test("user-choices seed 68: a record that it was excluded elsewhere meanwhile ends, so it is fetched", () => {
  const rig = acknowledged(OUT, (r) => {
    r.vault.userSave(A_MD, text(C3));
    r.store.commit({ putExclusions: [{ fileId: F1, path: INSIDE, kind: "excluded" }] });
    r.crash();
    r.boot();
  });
  assert.deepEqual([rig.read(A_MD), rig.read(OUT)], [C3, C2]);
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("near miss: with the bytes it knows it moves as before and nothing more is sent", () => {
  const rig = acknowledged(OUT, () => undefined);
  assert.deepEqual([rig.read(A_MD), rig.read(OUT)], [null, C2]);
  assert.equal(rig.queue().length, 0);
});

test("near miss: between two excluded paths the user's work moves nowhere (decision M)", () => {
  const rig = acknowledged(INSIDE, (r) => r.vault.userSave(A_MD, text(C3)));
  assert.deepEqual([rig.read(A_MD), rig.read(INSIDE)], [C3, null]);
  assert.equal(rig.queue().length, 0);
});

test("near miss: a file the user put at the synced path is kept, and nothing is overwritten", () => {
  const rig = acknowledged(OUT, (r) => {
    r.vault.userSave(A_MD, text(C3));
    r.vault.seedFile(OUT, text("mine"));
  });
  assert.deepEqual([rig.read(A_MD), rig.read(OUT)], [C3, "mine"]);
});
