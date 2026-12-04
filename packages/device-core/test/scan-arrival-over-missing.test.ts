/**
 * Owner decision AA (2026-11-23, FR-119), on the scan's route (seed 658, high-sequence, 218
 * actions, device C): a bound file is recorded missing at a path, and while the device runs the
 * user moves another file onto that path. The rename event waits behind a scan (the startup scan,
 * or the rescan after a rule change), and the scan hashes the path with the moved file already
 * there. The scan must not take that file for the missing file returning: a vault event the
 * running device received shows the file arrived there, so it is another file, recorded by the
 * event's own rule. The missing file keeps its missing item and no edit of it is queued.
 *
 * Near misses: a file put there while the device was down has no event, and the startup scan still
 * takes it for the missing file returning (decision F2); a waiting event at another path changes
 * nothing; a waiting save over a file that was put there while the device was down is still that
 * file returning.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { A_MD, B_MD, C2, C3, F1, hashOf, Rig, text } from "./harness.js";

/** F1 is bound at notes/a.md, and the device has recorded it missing there. */
function missingF1(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.evict(A_MD);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  return rig;
}

/** The device restarts and stops just before its startup scan hashes the first bound file. */
function restartUntilScanHashes(rig: Rig): void {
  rig.crash();
  rig.boot((effect) => effect.kind === "vault-hash");
}

/** The vault events of what the user just did reach the running device, and it works them off. */
function deliverWaiting(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  rig.answerPulls();
}

const onF1 = (q: QueueItem): boolean => q.target.kind === "file" && q.target.file === F1;

test("seed 658: a file the user moves onto a missing file's path while a scan waits to hash it is not that file returning", () => {
  const rig = missingF1();
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: B_MD }]],
  );
  restartUntilScanHashes(rig);
  rig.vault.userRename(B_MD, A_MD);
  deliverWaiting(rig);
  assert.deepEqual(rig.queue().filter(onF1), [], "no edit of the missing file");
  assert.deepEqual(
    rig.snapshot().missing,
    [{ fileId: F1, path: A_MD, holdId: null }],
    "F1 keeps its missing item",
  );
  assert.equal(rig.read(A_MD), C2, "the moved file is where the user put it");
  assert.ok(
    rig.queue().some((q) => q.kind === "create" && q.contentHash === hashOf(C2)),
    "the moved file is still its own create",
  );
});

test("decision AA: a file the user creates at a missing file's path while a scan waits to hash it is a new file", () => {
  const rig = missingF1();
  restartUntilScanHashes(rig);
  rig.vault.userSave(A_MD, text(C3));
  deliverWaiting(rig);
  assert.deepEqual(rig.queue().filter(onF1), [], "no edit of the missing file");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash, q.target]),
    [["create", hashOf(C3), { kind: "path", path: A_MD }]],
  );
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
});

test("near miss, decision F2: a file put there while the device was down, with no event, is the missing file returning", () => {
  const rig = missingF1();
  rig.crash();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash, q.target]),
    [["edit", hashOf(C3), { kind: "file", file: F1 }]],
  );
  assert.deepEqual(rig.snapshot().missing, [], "the file returned");
});

test("near miss, decision F2: a waiting event at another path does not keep the file from returning", () => {
  const rig = missingF1();
  rig.crash();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot((effect) => effect.kind === "vault-hash");
  rig.vault.userSave(B_MD, text(C2));
  deliverWaiting(rig);
  assert.deepEqual(
    rig
      .queue()
      .filter(onF1)
      .map((q) => [q.kind, q.contentHash]),
    [["edit", hashOf(C3)]],
  );
  assert.deepEqual(rig.snapshot().missing, [], "the file returned");
});

test("near miss, decision F2: a waiting save over a file put there while the device was down is still that file returning", () => {
  const rig = missingF1();
  rig.crash();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot((effect) => effect.kind === "vault-hash");
  rig.vault.userSave(A_MD, text(C2));
  deliverWaiting(rig);
  assert.ok(rig.queue().length > 0);
  assert.ok(rig.queue().every(onF1), "every recorded change is an edit of F1");
  assert.equal(rig.queue().at(-1)?.contentHash, hashOf(C2));
  assert.deepEqual(rig.snapshot().missing, [], "the file returned");
});
