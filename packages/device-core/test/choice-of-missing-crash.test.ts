/**
 * FR-134, FR-119 (user-choices seeds 22 and 29): "download again" of a missing file with unsent saves is
 * durable (`DeviceSyncState.downloadAgain`). A crash before the saves were acknowledged lost the choice,
 * and the acknowledgement then ended the fetch: the file stayed missing though the user had asked for it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HoldId, OperationResult } from "@obsidockd/protocol";
import type { DeviceInput } from "#src/machine.js";
import {
  A_MD,
  B_MD,
  binding,
  C2,
  C3,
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

const DOWNLOAD_AGAIN: DeviceInput = {
  kind: "user-choice",
  choice: { item: "missing", file: F1, choice: "download-again" },
};

/** F1 was saved twice and then vanished, with both saves unsent and no event. */
function missingWithEdits(holdId: HoldId | null = null): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  rig.vault.evict(A_MD);
  rig.store.commit({ putMissing: [{ fileId: F1, path: A_MD, holdId }] });
  rig.crash();
  rig.respondTransfer = serveContents(
    new Map([
      ["Q1", C2],
      ["Q2", C3],
    ]),
    { revision: rev("Q2"), path: A_MD, content: C3 },
  );
  rig.boot();
  return rig;
}

/** Commits every save the device sends, until it sends no more. */
function answer(rig: Rig): void {
  let n = 0;
  for (let guard = 0; guard < 20 && rig.state.awaiting !== null; guard++) {
    if (rig.state.awaiting.kind === "pull") {
      const start = rig.snapshot().state.cursor ?? pos(100);
      const answered = page(rig.counter(), [], { start, end: start, head: pos(110) });
      rig.input({ kind: "response", response: answered });
      continue;
    }
    const results = rig.lastOps().map((op): OperationResult => {
      n++;
      const item = rig.queue().find((q) => q.operationId === op.operationId);
      return {
        operationId: op.operationId,
        outcome: "committed",
        revision: rev(item?.contentHash === hashOf(C3) ? "Q2" : "Q1"),
        contentHash: item?.contentHash ?? hashOf(C2),
        position: pos(100 + n),
        file: F1,
        currentPath: A_MD,
      };
    });
    rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(110)) });
  }
}

test("FR-134: the choice survives a crash before the saves are acknowledged", () => {
  const rig = missingWithEdits();
  rig.input(DOWNLOAD_AGAIN);
  assert.deepEqual(rig.snapshot().state.downloadAgain, [F1]);
  rig.crash();
  rig.boot();
  answer(rig);
  assert.equal(rig.read(A_MD), C3);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.snapshot().state.downloadAgain, undefined, "carried out");
});

test("near miss: a missing file nobody chose stays missing across a crash", () => {
  const rig = missingWithEdits();
  rig.crash();
  rig.boot();
  answer(rig);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.snapshot().missing.length, 1);
});

test("near miss: a file that returned after the choice ends it, and a later loss is not fetched", () => {
  const rig = missingWithEdits();
  rig.input(DOWNLOAD_AGAIN);
  rig.crash();
  rig.vault.seedFile(A_MD, text(C3));
  rig.boot();
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.snapshot().state.downloadAgain, undefined);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.evict(A_MD);
  rig.crash();
  rig.boot();
  answer(rig);
  assert.equal(rig.read(A_MD), null);
});

test("near miss: a held delete's item takes no choice", () => {
  const held = missingWithEdits("HOLD" as HoldId);
  held.input(DOWNLOAD_AGAIN);
  assert.equal(held.snapshot().state.downloadAgain, undefined);
});

test("two choices made at one time are both kept (user-choices seed 561)", () => {
  const F2 = fileId("F2");
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: A_MD }), binding({ fileId: F2, path: B_MD })]);
  rig.store.commit({
    putMissing: [F1, F2].map((file) => ({
      fileId: file,
      path: file === F1 ? A_MD : B_MD,
      holdId: null,
    })),
  });
  rig.boot();
  rig.vault.userSave(path("notes/own.md"), text(C2));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  assert.notEqual(rig.open, null, "a job is under way");
  for (const file of [F1, F2]) {
    rig.step({ kind: "user-choice", choice: { item: "missing", file, choice: "download-again" } });
  }
  rig.run((effect) => effect.kind === "transfer" || effect.kind === "send");
  assert.deepEqual([...(rig.snapshot().state.downloadAgain ?? [])].sort(), [F1, F2].sort());
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assert.equal(rig.bindingOf(F2)?.needsCurrent, true);
});
