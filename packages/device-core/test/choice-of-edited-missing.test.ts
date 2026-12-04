/**
 * FR-119, FR-134: "download again" of a missing file whose last saves are still to be sent. The
 * acknowledgement of a save says the server has that content, not that the device holds the file: it
 * has no local file. So the file stays marked to be fetched, and the choice is carried out once
 * nothing of it is unsent.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HoldId, OperationResult } from "@obsidockd/protocol";
import type { DeviceInput } from "#src/machine.js";
import {
  A_MD,
  C2,
  C3,
  F1,
  hashOf,
  page,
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

test("FR-134: a file chosen again while its saves are unsent is fetched when they are acknowledged", () => {
  const rig = missingWithEdits();
  rig.input(DOWNLOAD_AGAIN);
  assert.equal(rig.read(A_MD), null, "its unsent saves come first (FR-049)");
  answer(rig);
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.read(A_MD), C3, "the last version the user wanted");
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
});

test("near miss: a missing file nobody chose stays missing when its saves are acknowledged", () => {
  const rig = missingWithEdits();
  answer(rig);
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.read(A_MD), null);
  assert.deepEqual(
    rig.snapshot().missing.map((m) => m.fileId),
    [F1],
  );
});

test("near miss: a missing file whose hold is unresolved is not fetched", () => {
  const rig = missingWithEdits("HOLD" as HoldId);
  rig.input(DOWNLOAD_AGAIN);
  answer(rig);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.snapshot().missing.length, 1);
});

test("near miss: a file that is there and whose save is acknowledged is not fetched", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  answer(rig);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  assert.equal(rig.transfers.filter((t) => t.kind === "download").length, 0);
});

test("near miss: a file returned after the choice, saved again and missing again, is not fetched", () => {
  const rig = missingWithEdits();
  rig.input(DOWNLOAD_AGAIN);
  answer(rig);
  assert.equal(rig.read(A_MD), C3);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.evict(A_MD);
  rig.crash();
  rig.boot();
  answer(rig);
  assert.equal(rig.read(A_MD), null, "the choice was about the first loss alone");
});
