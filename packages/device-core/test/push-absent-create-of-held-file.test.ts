/**
 * The acknowledgement of a queued create recorded absent (`QueueItem.foundAbsent`, owner decisions F
 * and X) that names a server file the device already holds (FR-119, FR-042; the audit behind seed
 * 309). A pull brought the file before the acknowledgement: the create's own result was lost, or
 * another device's file of the same content is at the path and the server answers `already-present`.
 *
 * The create's file is gone and the server file's stands at its path: two files, and the missing
 * item is about the second. Recorded missing, the user's next save in it was read as a new file
 * (decision AA) and sent as a create, which the server answers with a conflict copy.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import {
  C1,
  C2,
  C3,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const G1 = fileId("G1");
const N_MD = path("notes/n.md");
const M_MD = path("notes/m.md");

/** A create of N with C2, found absent by a start after the file vanished while the device was down. */
function absentCreate(edit: string | null = null): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  if (edit !== null) {
    rig.vault.userSave(N_MD, text(edit));
    rig.deliverEvents();
  }
  rig.crash();
  rig.vault.userDelete(N_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.respondTransfer = serveContents(
    new Map([
      ["RG", C2],
      ["RH", C1],
    ]),
  );
  rig.boot();
  assert.equal(rig.queue()[0]?.foundAbsent, true);
  return rig;
}

function answer(rig: Rig, result: Partial<OperationResult>): void {
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      rig
        .lastOps()
        .map((op) => ({ operationId: op.operationId, ...result }) as unknown as OperationResult),
    ),
  });
}

/** The server takes nothing yet, and the pull that follows brings G1 at `at`. */
function pulled(rig: Rig, fields: { revision?: string; content?: string; at?: typeof N_MD }): void {
  answer(rig, { outcome: "retry-later" });
  assert.equal(rig.state.awaiting?.kind, "pull");
  const entries = [
    entry({
      seq: 101,
      file: G1,
      revision: fields.revision ?? "RG",
      content: fields.content ?? C2,
      path: fields.at ?? N_MD,
      kind: "create",
      changes: ["content", "path"],
    }),
  ];
  rig.input({
    kind: "response",
    response: page(rig.counter(), entries, { end: pos(101) }),
  });
  rig.input({ kind: "timer", purpose: "retry" });
}

/** Answers the pulls and the create's push, with G1. */
function acknowledge(rig: Rig, outcome: "committed" | "already-present"): void {
  for (let round = 0; round < 6; round += 1) {
    if (rig.state.awaiting?.kind === "pull") rig.answerPulls(pos(101));
    else if (rig.state.awaiting?.kind === "push" && rig.lastOps()[0]?.kind === "create") {
      answer(rig, {
        outcome,
        revision: rev("RG"),
        contentHash: hashOf(C2),
        position: pos(101),
        file: G1,
        currentPath: N_MD,
      });
      return;
    } else rig.input({ kind: "timer", purpose: "retry" });
  }
  assert.fail("the create was never sent again");
}

for (const outcome of ["already-present", "committed"] as const) {
  test(`an absent create answered ${outcome} with a file the device wrote at the path leaves no missing item, and a save there is that file's edit`, () => {
    const rig = absentCreate();
    pulled(rig, {});
    assert.equal(rig.read(N_MD), C2);
    acknowledge(rig, outcome);
    assert.deepEqual(rig.snapshot().missing, []);
    rig.vault.userSave(N_MD, text(C3));
    rig.deliverEvents();
    assert.deepEqual(
      rig.queue().map((q) => [q.kind, q.target]),
      [["edit", { kind: "file", file: G1 }]],
    );
  });
}

test("the file the device holds at another path stays bound there, not missing at the create's path", () => {
  const rig = absentCreate();
  pulled(rig, { at: M_MD });
  assert.equal(rig.read(M_MD), C2);
  acknowledge(rig, "committed");
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.bindingOf(G1)?.path, M_MD);
});

test("near miss: with nothing pulled before the acknowledgement the file is missing, as before", () => {
  const rig = absentCreate();
  acknowledge(rig, "already-present");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
});

test("near miss: a file pulled before the acknowledgement whose own local file vanished is missing", () => {
  const rig = absentCreate();
  pulled(rig, {});
  rig.crash();
  rig.vault.evict(N_MD);
  rig.boot();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
  acknowledge(rig, "committed");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
});

test("near miss: with an edit queued behind the create, whose content the pulled file does not hold, nothing changes", () => {
  const rig = absentCreate(C3);
  pulled(rig, {});
  acknowledge(rig, "committed");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
});
