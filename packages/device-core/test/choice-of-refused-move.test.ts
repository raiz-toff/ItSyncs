/**
 * FR-134, FR-119, FR-044 (owner ruling of 2026-12-01; extended survey seeds 134, 205, 264, 280, 344 and
 * 360): `download-again` is not offered for a missing file whose own move the server refused. Only a fix
 * of the path ends the refusal, so the choice was taken and then waited for ever, with the device
 * reporting *syncing*. Now the item says what to do: the status is *error* with `resolve-blocked-items`,
 * and a choice that arrives anyway is told so.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HoldId, MissingItem, QueueItem } from "@obsidockd/protocol";
import { deviceStatus } from "#src/status.js";
import { missingItemChoices } from "#src/user-choices.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  F1,
  fileId,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const P = path("other/p.md");

function refuseMove(rig: Rig): void {
  rig.vault.userRename(A_MD, P);
  rig.deliverEvents();
  const op = rig.queue().find((q: QueueItem) => q.kind === "move" && q.status === "sent");
  assert.ok(op !== undefined, "the move is sent");
  const result = { operationId: op.operationId, outcome: "path-collision", collidingPaths: [P] };
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [result as never], pos(101)),
  });
  rig.answerPulls();
}

/** F1's file, at `P` after its refused move or at `A_MD`, is gone when the device starts. */
function missing(refused = true): Rig {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD, base: rev("R2") })]).ready();
  rig.vault.seedFile(B_MD, text(C1));
  if (refused) refuseMove(rig);
  rig.vault.evict(refused ? P : A_MD);
  rig.crash();
  rig.boot();
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R1"),
    path: A_MD,
    content: C1,
  });
  rig.answerPulls();
  return rig;
}

const missingItem = (rig: Rig): MissingItem => {
  const item = rig.snapshot().missing.find((m) => m.fileId === F1);
  assert.ok(item !== undefined, "F1 is missing");
  return item;
};

function chooseAgain(rig: Rig): void {
  rig.input({
    kind: "user-choice",
    choice: { item: "missing", file: F1, choice: "download-again" },
  } as never);
  rig.answerPulls();
}

const statusOf = (rig: Rig): unknown[] => {
  const { state, detail } = deviceStatus(rig.state);
  return [state, detail.nextStep];
};

const notices = (rig: Rig): unknown[] => rig.notices.filter((code) => code === "missing-item");

test("FR-134: a missing file whose own move is refused is not offered download-again, and says what to do", () => {
  const rig = missing();
  assert.deepEqual(missingItemChoices(rig.snapshot(), missingItem(rig)), ["keep"]);
  assert.deepEqual(statusOf(rig), ["error", "resolve-blocked-items"]);
});

test("a choice that arrives anyway changes nothing and is told why", () => {
  const rig = missing();
  chooseAgain(rig);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.read(P), null);
  missingItem(rig);
  assert.deepEqual(notices(rig), ["missing-item"]);
  assert.deepEqual(statusOf(rig), ["error", "resolve-blocked-items"]);
});

test("content to be fetched for it waits for the user, who is told, not silently", () => {
  const rig = missing();
  const found = rig.bindingOf(F1);
  assert.ok(found !== undefined);
  rig.crash();
  rig.store.commit({ putBindings: [{ ...found, needsCurrent: true }] });
  rig.boot();
  rig.answerPulls();
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assert.deepEqual(statusOf(rig), ["error", "resolve-blocked-items"]);
});

test("near miss: a missing file with no refused move is offered it, and it is downloaded", () => {
  const rig = missing(false);
  assert.deepEqual(missingItemChoices(rig.snapshot(), missingItem(rig)), [
    "keep",
    "download-again",
  ]);
  assert.deepEqual(statusOf(rig), ["error", "review-missing-items"]);
  chooseAgain(rig);
  assert.equal(rig.read(A_MD), C1);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(notices(rig), []);
});

test("near miss: another file's refusal does not take the offer away, and a hold still does", () => {
  const rig = missing();
  const other = { fileId: F2, path: B_MD, holdId: null };
  assert.deepEqual(missingItemChoices(rig.snapshot(), other), ["keep", "download-again"]);
  assert.deepEqual(missingItemChoices(rig.snapshot(), { ...other, holdId: "H1" as HoldId }), [
    "keep",
  ]);
});
