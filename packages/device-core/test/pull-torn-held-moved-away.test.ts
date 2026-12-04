/**
 * FR-125 (seeds 3979 and 5899, a local change that stays unrecorded for ever): a write of a file the
 * device holds tore and waits for the conflict copy of the bytes at its path, and the user moves the
 * file away meanwhile. The wait is that file's, whatever path the file has now: it keeps nothing
 * from being recorded that another file put at the old path, and the copy's acknowledgement ends it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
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
  serveContents,
  text,
} from "./harness.js";

const TODO = path("todo.md");
const COPY = path("notes/a (conflict).md");
const G1 = fileId("G1");

/** F1's write of C2 over C1 was interrupted, and the user's C9 was found at its path instead. */
function waitingRig(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [
          entry({ seq: 101, kind: "edit", file: F1, path: A_MD, content: C2 }),
        ]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  assert.equal(rig.snapshot().intents.filter((i) => i.awaitingCopy).length, 1, "the write waits");
  return rig;
}

function retry(rig: Rig): void {
  rig.answerPulls(pos(101));
  if (rig.state.awaiting?.kind === "push") {
    rig.input({
      kind: "response",
      response: pushResult(
        rig.counter(),
        rig.lastOps().map((o) => ({ operationId: o.operationId, outcome: "retry-later" as const })),
        pos(101),
      ),
    });
  }
  rig.answerPulls(pos(101));
}

/** Sends the queue again and answers the conflict copy as made; everything else is tried later. */
function acknowledgeCopy(rig: Rig): void {
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls(pos(101));
  const ops = rig.lastOps();
  assert.ok(ops.some((o) => o.kind === "conflict-copy"));
  const made = (operationId: OperationResult["operationId"]): OperationResult => ({
    operationId,
    outcome: "conflict-copy",
    copy: { file: G1, path: COPY, revision: rev("RC") },
    contentHash: hashOf(C9),
    position: pos(102),
    file: F1,
  });
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      ops.map((o) =>
        o.kind === "conflict-copy"
          ? made(o.operationId)
          : { operationId: o.operationId, outcome: "retry-later" as const },
      ),
      pos(102),
    ),
  });
}

function waits(rig: Rig): unknown[] {
  return rig.snapshot().intents.filter((i) => i.awaitingCopy);
}

test("FR-125: the copy's acknowledgement ends the wait of a file the user moved away, and reads what they saved in it", () => {
  const rig = waitingRig();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  retry(rig);
  rig.vault.userRename(A_MD, TODO);
  rig.deliverEvents();
  acknowledgeCopy(rig);
  assert.deepEqual(waits(rig), []);
  assert.equal(rig.bindingOf(F1)?.pending, null);
  assert.equal(rig.read(TODO), C3, "the user's file is where they put it");
  assert.ok(
    rig.queue().some((q) => q.kind === "edit" && q.contentHash === hashOf(C3)),
    "the save the wait kept back is recorded",
  );
});

test("FR-125: a new file at the path the waiting file was moved from is recorded", () => {
  const rig = waitingRig();
  retry(rig);
  rig.vault.userRename(A_MD, TODO);
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C1));
  rig.deliverEvents();
  assert.ok(
    rig.queue().some((q) => q.kind === "create" && q.contentHash === hashOf(C1)),
    "the new file is recorded while the copy is still unsent",
  );
});

test("FR-125: a delete of the moved file ends its wait", () => {
  const rig = waitingRig();
  retry(rig);
  rig.vault.userRename(A_MD, TODO);
  rig.deliverEvents();
  rig.vault.userDelete(TODO);
  rig.deliverEvents();
  assert.deepEqual(waits(rig), []);
});

test("FR-125 near miss: a save over the waiting bytes is not recorded, and the write is resumed", () => {
  const rig = waitingRig();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  retry(rig);
  assert.ok(!rig.queue().some((q) => q.kind !== "conflict-copy"), "nothing else is recorded");
  acknowledgeCopy(rig);
  assert.equal(rig.read(A_MD), C3, "the save is never overwritten");
  assert.ok(
    rig.queue().some((q) => q.kind === "conflict-copy" && q.contentHash === hashOf(C3)),
    "the resumed write finds the save and makes its copy",
  );
});

test("FR-125 near miss: another file's move leaves the wait alone", () => {
  const rig = waitingRig();
  rig.vault.userSave(B_MD, text(C3));
  rig.deliverEvents();
  retry(rig);
  rig.vault.userRename(B_MD, TODO);
  rig.deliverEvents();
  assert.equal(waits(rig).length, 1);
});
