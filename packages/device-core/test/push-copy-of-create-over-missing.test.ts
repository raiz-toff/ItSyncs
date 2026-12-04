/**
 * A create saved over a missing file's path that the server answers `conflict-copy`
 * (FR-030, FR-119, owner decisions AA and X).
 *
 * Seed 502 at 157 actions, device B: server file F is bound at `inbox.md` and reported missing (its
 * local file went with no delete event). The user saves a new file there: a create (decision AA).
 * The server still holds F at that path, so it answers `conflict-copy`. Before the fix the device
 * took the create's file for absent because a file it held only from the server was bound at the
 * path, although that file was recorded missing and so had no local file there. The copy was bound
 * missing at its own path, the user's file stayed at `inbox.md` belonging to no file, was found
 * again as a new file and sent as another create, answered `conflict-copy` again, for ever: one
 * new server file and one more missing item per round (222 copies when the run was stopped).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  binding,
  C2,
  C3,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const N_MD = path("notes/n.md");
const COPY = fileId("K1");
const COPY_PATH = path("notes/a (conflict).md");

function answer(rig: Rig, results: OperationResult[], seen = pos(101)): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
}

/** F1's local file went while the device was down; the user then saves a new file at its path. */
function createOverMissing(): { rig: Rig; create: string } {
  const rig = Rig.synced();
  rig.vault.evict(A_MD);
  rig.ready();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [create] = rig.queue();
  assert.ok(create?.kind === "create" && create.status === "sent", "decision AA: a create");
  return { rig, create: create.operationId };
}

test("decision AA, FR-030: the copy of a create saved over a missing file takes the user's local file, and nothing is sent again", () => {
  const { rig, create } = createOverMissing();
  answer(rig, [
    {
      operationId: create as never,
      outcome: "conflict-copy",
      copy: { file: COPY, path: COPY_PATH, revision: rev("RC") },
      contentHash: hashOf(C2),
      position: pos(101),
      file: F1,
    },
  ]);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(COPY_PATH), C2, "the user's bytes are the copy, at the copy's path");
  assert.equal(rig.bindingOf(COPY)?.path, COPY_PATH);
  assert.equal(
    rig.snapshot().missing.some((m) => m.fileId === COPY),
    false,
    "the copy has a local file, so it is not missing",
  );
  assert.deepEqual(
    rig.queue().filter((q) => q.kind === "create"),
    [],
    "the user's file is not recorded as a new file a second time",
  );
  assert.equal(
    rig.sent.filter((r) => r.kind === "push").length,
    1,
    "one create was pushed, and no other",
  );
});

test("near miss (seed 83): when the server file bound at the create's path is held there by the device's records, the create's file is absent and the copy is bound missing", () => {
  const { rig, create } = createOverMissing();
  // The same records without F1's missing item: the device wrote F1 at the path from the server
  // and holds it there, so the bytes at the path are F1's and the create's own file is gone.
  rig.store.commit({ removeMissing: [F1] });
  assert.ok(rig.state.store !== null);
  rig.state = { ...rig.state, store: { ...rig.state.store, missing: [] } };
  answer(rig, [
    {
      operationId: create as never,
      outcome: "conflict-copy",
      copy: { file: COPY, path: COPY_PATH, revision: rev("RC") },
      contentHash: hashOf(C2),
      position: pos(101),
      file: F1,
    },
  ]);
  assert.equal(rig.bindingOf(COPY)?.path, COPY_PATH);
  assert.deepEqual(
    rig.snapshot().missing.filter((m) => m.fileId === COPY),
    [{ fileId: COPY, path: COPY_PATH, holdId: null }],
    "FR-119: the copy is reported missing, and no local file moved",
  );
  assert.equal(rig.read(COPY_PATH), null);
  assert.equal(rig.read(A_MD), C2, "the file at the path is left alone");
});

/**
 * Seed 309: F1 is missing at A, the user moved F2 there and deleted it, and then saved a new file
 * there. F1 has no local file at the path because it is missing, F2 because it was deleted.
 */
function createOverMissingAndDeleted(): { rig: Rig; create: string } {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD, base: rev("R2") })]);
  rig.vault.evict(A_MD);
  rig.ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(B_MD, A_MD);
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(N_MD, A_MD);
  rig.deliverEvents();
  const create = rig.queue().find((q) => q.kind === "create");
  assert.ok(create !== undefined);
  return { rig, create: create.operationId };
}

test("seed 309: a missing file and a deleted one at the path together are no server file there, so the copy of a create moved onto it is not missing", () => {
  const { rig, create } = createOverMissingAndDeleted();
  for (let round = 0; round < 6 && rig.bindingOf(COPY) === undefined; round += 1) {
    if (rig.state.awaiting?.kind === "push") {
      answer(
        rig,
        rig.lastOps().map((op) =>
          op.operationId === create
            ? {
                operationId: op.operationId,
                outcome: "conflict-copy",
                copy: { file: COPY, path: COPY_PATH, revision: rev("RC") },
                contentHash: hashOf(C2),
                position: pos(101),
                file: F1,
              }
            : { operationId: op.operationId, outcome: "retry-later" },
        ),
      );
    } else if (rig.state.awaiting?.kind === "pull") rig.answerPulls(pos(101));
    else rig.input({ kind: "timer", purpose: "retry" });
  }
  assert.ok(rig.bindingOf(COPY) !== undefined);
  assert.equal(
    rig.snapshot().missing.some((m) => m.fileId === COPY),
    false,
    "the user's file stands where the user moved it",
  );
});

test("seed 309 by a scan: the create is not marked absent while its file is listed there", () => {
  const { rig, create } = createOverMissingAndDeleted();
  rig.crash();
  rig.vault.seedFile(A_MD, text(C3));
  rig.boot();
  assert.equal(rig.queue().find((q) => q.operationId === create)?.foundAbsent, undefined);
});
