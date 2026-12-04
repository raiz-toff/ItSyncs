/**
 * Decision M (seed 5759, device C): the device holds F in a folder its rules exclude, and the user
 * saved over it there, which records nothing. The server then deletes F. The saved bytes were kept, as
 * unrecorded local content is, and with them the binding, marked needsCurrent: it named a file the
 * server does not have for as long as the rule stood. The delete ends the binding and the local file
 * stays, as the user's own file, sent as a new one once the rules include the folder.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, C1, C2, entry, F1, hashOf, page, path, pushResult, Rig, text } from "./harness.js";

function rules(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
}

interface Shape {
  readonly excluded?: string;
  readonly saved?: "under the rule" | "no";
}

/** F1 is bound at A_MD; the folder is excluded and the server's delete of F1 is pulled. */
function deleted({ excluded = "notes", saved = "under the rule" }: Shape = {}): Rig {
  const rig = Rig.synced().ready();
  rules(rig, [excluded]);
  if (saved === "under the rule") {
    rig.vault.userSave(A_MD, text(C2));
    rig.deliverEvents();
  }
  if (rig.state.awaiting?.kind === "push") {
    const results = rig
      .lastOps()
      .map(({ operationId }) => ({ operationId, outcome: "retry-later" as const }));
    rig.input({ kind: "response", response: pushResult(rig.counter(), results) });
  }
  if (rig.state.awaiting === null) rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.state.awaiting?.kind, "pull");
  return received(rig);
}

function received(rig: Rig): Rig {
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, state: "deleted" })]),
  });
  rig.run();
  return rig;
}

test("seed 5759: a pulled delete ends the binding of a file saved over under the rule, and the local file stays", () => {
  const rig = deleted();
  assert.equal(rig.bindingOf(F1), undefined);
  assert.equal(rig.read(A_MD), C2);
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(rig.snapshot().exclusions, []);
  rules(rig, []);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["create", hashOf(C2)]],
    "once the folder is included it is the user's new file",
  );
});

test("near miss: a save in a synced folder is recorded, and the delete does not end the file", () => {
  const rig = deleted({ excluded: "archive" });
  assert.equal(rig.read(A_MD), C2);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["edit"],
  );
  assert.notEqual(rig.bindingOf(F1), undefined);
});

test("untouched bytes under the rule stay too, as the kept copy of a deleted file (owner ruling of 2026-12-01)", () => {
  const rig = deleted({ saved: "no" });
  assert.equal(rig.read(A_MD), C1);
  assert.deepEqual(rig.snapshot().state.keptCopies, [
    { file: F1, path: A_MD, contentHash: hashOf(C1), told: false },
  ]);
});
