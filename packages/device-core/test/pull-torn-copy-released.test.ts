/**
 * FR-125, data-model 3.6: a write that waits for the copy of its torn bytes (`awaitingCopy`) is
 * ended when the copy is acknowledged, whether or not the original file's binding still carries
 * the write's pending values (seed 978: the user deleted the file while the copy was queued).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, SequencedRequest } from "@obsidockd/protocol";
import {
  B_MD,
  C2,
  C9,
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

const TORN = new TextDecoder().decode(text(C2).slice(0, 4));
const F2 = fileId("F2");
const G1 = fileId("G1");
const COPY = path("notes/b (conflict).md");

/** A device whose first write of a new server file F2 at notes/b.md tore, then restarted. */
function tornNewFileRig(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [
          entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 }),
        ]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  rig.boot();
  rig.deliverEvents();
  return rig;
}

function copyMade(operationId: OperationResult["operationId"]): OperationResult {
  return {
    operationId,
    outcome: "conflict-copy",
    copy: { file: G1, path: COPY, revision: rev("RC") },
    contentHash: hashOf(TORN),
    position: pos(103),
    file: F2,
  };
}

function acknowledgeCopy(rig: Rig): void {
  rig.answerPulls(pos(101));
  const push = rig.sent
    .filter((r): r is Extract<SequencedRequest, { kind: "push" }> => r.kind === "push")
    .at(-1);
  const op = push?.operations[0];
  assert.ok(op !== undefined);
  assert.equal(op.kind, "conflict-copy");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [copyMade(op.operationId)], pos(103)),
  });
  rig.deliverEvents();
}

test("FR-125 near-miss: the copy is acknowledged while the file still has the write's pending values, and the write finishes as before", () => {
  const rig = tornNewFileRig();
  assert.equal(rig.bindingOf(F2)?.pending?.path, B_MD);
  acknowledgeCopy(rig);
  assert.deepEqual(
    rig.snapshot().intents.filter((i) => i.awaitingCopy),
    [],
  );
  assert.notEqual(rig.read(B_MD), TORN, "the write finished over its own torn bytes");
});

test("FR-125 (seed 978): the copy is acknowledged after the user deleted the file; the wait ends and a later save at the path is recorded", () => {
  const rig = tornNewFileRig();
  rig.crash();
  rig.vault.userDelete(B_MD);
  const held = rig.bindingOf(F2);
  assert.ok(held !== undefined);
  // The durable state seed 978 reached: the file no longer carries the write's pending values.
  rig.store.commit({ putBindings: [{ ...held, pending: null, needsCurrent: true }] });
  rig.boot();
  rig.deliverEvents();
  acknowledgeCopy(rig);
  assert.deepEqual(
    rig.snapshot().intents.filter((i) => i.awaitingCopy),
    [],
    "no write is left waiting for a copy",
  );
  assert.equal(rig.read(B_MD), null, "nothing is written");
  rig.vault.userSave(B_MD, text(C9));
  rig.deliverEvents();
  assert.ok(
    rig.queue().some((q) => q.contentHash === hashOf(C9)),
    "the later save is recorded",
  );
});
