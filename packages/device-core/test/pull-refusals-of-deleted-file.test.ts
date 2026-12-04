/**
 * Decision AV (2026-11-26; seeds 360, 289): when a pulled delete ends a file's binding, the file's
 * own refusal items (`targetPath` null) and the refused queued operation behind them end with it,
 * and the paths they stood at are read again, so a file the user saved there while the item
 * withheld it is recorded as the new file it is. Another file's item, a rule 2a item and a file
 * with no refusal are untouched.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HoldId, OperationResult, PresentedEntry, VaultPath } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  binding,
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
  seq,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const SHARED = path("notes/shared.md");

function answer(rig: Rig, results: OperationResult[]): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(100)) });
  rig.answerPulls(pos(100));
}

/** The user moves the file at `from` to `to`; the server refuses the move for its path. */
function moveRefused(rig: Rig, from: VaultPath, to: VaultPath): void {
  rig.vault.userRename(from, to);
  rig.deliverEvents();
  const op = rig.lastOps().at(-1);
  assert.ok(op !== undefined && op.kind === "move");
  answer(rig, [{ operationId: op.operationId, outcome: "path-collision", collidingPaths: [to] }]);
}

function twoFiles(): Rig {
  return Rig.synced({}, [binding({ fileId: F2, path: B_MD })]).ready();
}

/** Another device deleted `file`; the device pulls it. */
function pulledDelete(rig: Rig, file = F1, at = 101, end = at): void {
  // A file with an unacknowledged change is fetched again, and its current revision is the delete.
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R9"),
    path: A_MD,
    content: "",
    state: "deleted",
  });
  rig.input({
    kind: "hint",
    hint: { kind: "hint", vault: "vault-1", epoch: "e" as never, head: BigInt(at) as never },
  });
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: at, file, state: "deleted" })], {
      end: pos(end),
    }),
  });
}

/** The file at `at` is gone with no event, and the device restarts: its file is recorded missing. */
function goneAtStartup(rig: Rig, at: VaultPath): void {
  rig.vault.evict(at);
  rig.crash();
  rig.ready();
}

const itemsAt = (rig: Rig, at: VaultPath) => rig.snapshot().blocked.filter((b) => b.path === at);

test("decision AV: a pulled delete of a file ends its refusal item and refused move, and a file the user saved at the path is recorded", () => {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  assert.equal(itemsAt(rig, SHARED).length, 1);
  goneAtStartup(rig, SHARED);
  rig.vault.userSave(SHARED, text(C9));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move", "create"],
    "the item of a file missing there withholds no new file (decision BO)",
  );
  // The create is sent, so its push is answered before the pull: the server asks for it later.
  const create = rig.lastOps().at(-1);
  assert.ok(create !== undefined && create.kind === "create");
  answer(rig, [{ operationId: create.operationId, outcome: "retry-later" }]);
  pulledDelete(rig);
  assert.equal(rig.bindingOf(F1), undefined);
  assert.deepEqual(itemsAt(rig, SHARED), [], "the item ended with its file");
  const kinds = rig.queue().map((q) => [q.kind, q.contentHash]);
  assert.deepEqual(
    kinds,
    [["create", hashOf(C9)]],
    "the refused move is gone; the user's file is a create",
  );
});

test("decision AV near miss: another still-bound file's item at the same path keeps withholding", () => {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  // F2 was refused at the same path (blocked items are keyed by file and path, decision AG).
  rig.store.commit({
    putBlocked: [
      {
        path: SHARED,
        reason: "path-collision",
        fileId: F2,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  goneAtStartup(rig, SHARED);
  rig.vault.userSave(SHARED, text(C9));
  rig.deliverEvents();
  pulledDelete(rig);
  assert.ok(
    itemsAt(rig, SHARED).some((b) => b.fileId === F2),
    "F2's item stands",
  );
  assert.ok(!rig.queue().some((q) => q.kind === "create"), "F2's item still withholds");
});

test("decision AV near miss: a pulled delete of a file with no refusal changes nothing else", () => {
  const rig = twoFiles();
  moveRefused(rig, B_MD, SHARED);
  const before = rig.snapshot().blocked;
  pulledDelete(rig);
  assert.equal(rig.bindingOf(F1), undefined);
  assert.deepEqual(rig.snapshot().blocked, before);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move"],
  );
});

test("decision AV near miss: a rule 2a item of the deleted file is untouched", () => {
  const rig = twoFiles();
  rig.store.commit({
    putBlocked: [
      {
        path: A_MD,
        reason: "local-obstacle",
        fileId: F1,
        operationId: null,
        contentHash: null,
        targetPath: B_MD,
      },
    ],
  });
  rig.boot();
  const before = rig.snapshot().blocked;
  pulledDelete(rig);
  assert.deepEqual(rig.snapshot().blocked, before);
});

test("decision AV near miss: a path with no local file after the item ends causes no create", () => {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  goneAtStartup(rig, SHARED);
  pulledDelete(rig);
  assert.ok(!rig.queue().some((q) => q.kind === "create"), "nothing is there to record");
});

test("decision AV: a pulled delete of a missing file ends its refusal item and refused move while its tombstone stands (seed 102)", () => {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  goneAtStartup(rig, SHARED);
  assert.equal(rig.snapshot().missing.length, 1, "the file is recorded missing");
  // The page ends below the delete, so the tombstone stays: the file can be revived before the
  // cursor passes it, and nothing else would then end its items.
  pulledDelete(rig, F1, 101, 100);
  const bound = rig.bindingOf(F1);
  assert.ok(bound !== undefined && bound.tombstone === true, "the binding is a tombstone");
  assert.deepEqual(itemsAt(rig, SHARED), [], "the item ended with its file");
  assert.ok(!rig.queue().some((q) => q.kind === "move"), "the refused move ended with it");
});

test("decision AV near miss: a missing file that is not deleted keeps its refusal item and move", () => {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  goneAtStartup(rig, SHARED);
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R9"),
    path: A_MD,
    content: "x",
    state: "live",
  });
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, file: F1, state: "live" })], {
      end: pos(100),
    }),
  });
  assert.equal(itemsAt(rig, SHARED).length, 1, "the item stands");
  assert.ok(
    rig.queue().some((q) => q.kind === "move"),
    "the move stands",
  );
});

/** F1's move was refused; its local file is gone and the device holds no content of it. */
function refusedAndEmpty(held: boolean): Rig {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  const at = rig.bindingOf(F1);
  assert.ok(at !== undefined);
  rig.vault.evict(at.path);
  rig.store.commit({
    putBindings: [
      {
        ...at,
        needsCurrent: true,
        ...(held ? {} : { lastAck: null, heldContentSeq: 0n as never }),
      },
    ],
  });
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R9"),
    path: at.path,
    content: "fetched",
  });
  return rig;
}

test("decision AV (seed 102): a refused move of a file the device never held, revived after a delete, does not keep its current content from being fetched", () => {
  const rig = refusedAndEmpty(false);
  rig.crash();
  rig.ready();
  const at = rig.bindingOf(F1);
  assert.ok(at !== undefined);
  assert.equal(at.needsCurrent, false, "fetched");
  assert.equal(rig.read(at.path), "fetched");
});

test("decision AV near miss: a refused move of a file the device still holds keeps blocking its fetch", () => {
  const rig = refusedAndEmpty(true);
  rig.crash();
  rig.ready();
  const at = rig.bindingOf(F1);
  assert.ok(at !== undefined);
  assert.equal(at.needsCurrent, true, "not fetched");
  assert.ok(rig.snapshot().blocked.length > 0, "the item stands");
});

test("decision AV (seed 461): a pulled delete of a file whose kept content holds its binding still ends its refusal item and refused move, and the save they withheld is recorded", () => {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  atRefusedPath(rig);
  rig.vault.userSave(SHARED, text(C9));
  rig.deliverEvents();
  assert.equal(itemsAt(rig, SHARED).length, 1, "the item stands");
  assert.ok(!rig.queue().some((q) => q.kind === "edit"), "the save is withheld");
  pulledDelete(rig);
  assert.deepEqual(itemsAt(rig, SHARED), [], "the item ended with its file");
  assert.ok(!rig.queue().some((q) => q.kind === "move"), "the refused move ended with it");
  assert.ok(
    rig.queue().some((q) => q.contentHash === hashOf(C9)),
    "the user's save is recorded",
  );
});

/** The file's binding stands at the path its refused move named, where the user's file is. */
function atRefusedPath(rig: Rig): void {
  const at = rig.bindingOf(F1);
  assert.ok(at !== undefined);
  rig.store.commit({
    putBindings: [{ ...at, path: SHARED, canonicalKey: SHARED as never }],
  });
  rig.crash();
  rig.ready();
}

test("decision AV near miss (seed 461): another file's item at the path stays when kept content holds the deleted file", () => {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  rig.store.commit({
    putBlocked: [
      {
        path: SHARED,
        reason: "path-collision",
        fileId: F2,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  atRefusedPath(rig);
  rig.vault.userSave(SHARED, text(C9));
  rig.deliverEvents();
  pulledDelete(rig);
  assert.ok(
    itemsAt(rig, SHARED).some((b) => b.fileId === F2),
    "F2's item stands",
  );
});

/** F1 is missing at the device, and the device holds its content up to `held`. */
function missingHolding(held: number): Rig {
  const rig = Rig.synced({}, [
    binding({ fileId: F1, path: A_MD, heldContentSeq: seq(held) }),
  ]).ready();
  goneAtStartup(rig, A_MD);
  assert.equal(rig.snapshot().missing.length, 1, "the file is recorded missing");
  return rig;
}

test("rule 1c (seed 720): a pulled delete older than the content the device holds only advances the applied sequence of a missing file", () => {
  const rig = missingHolding(109);
  pulledDelete(rig, F1, 101, 101);
  const bound = rig.bindingOf(F1);
  assert.ok(bound !== undefined);
  assert.notEqual(bound.tombstone, true, "the file is not ended");
  assert.equal(bound.heldContentSeq, seq(109));
  assert.equal(bound.appliedSeq, seq(101));
  assert.equal(rig.snapshot().missing.length, 1, "the missing item stays");
});

test("rule 1c near miss (seed 720): a pulled delete newer than the content the device holds still ends a missing file", () => {
  const rig = missingHolding(100);
  pulledDelete(rig, F1, 101, 101);
  const bound = rig.bindingOf(F1);
  assert.ok(bound === undefined || bound.tombstone === true, "the file ended");
  assert.equal(rig.snapshot().missing.length, 0, "the missing item ended");
});

/** The user's delete of F1, after its move was refused, is held by the server under `holdId`. */
function deleteHeldAfterRefusedMove(holdId: HoldId): Rig {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  assert.equal(itemsAt(rig, SHARED).length, 1, "the item stands");
  rig.vault.userDelete(SHARED);
  rig.deliverEvents();
  const op = rig.lastOps().at(-1);
  assert.ok(op !== undefined && op.kind === "delete");
  answer(rig, [{ operationId: op.operationId, outcome: "delete-held", holdId, file: F1 }]);
  assert.ok(
    rig.snapshot().missing.some((m) => m.fileId === F1 && m.holdId === holdId),
    "a missing item carries the hold",
  );
  return rig;
}

function resolvedNote(kind: "hold-resolved" | "conflict-note", holdId: HoldId): PresentedEntry {
  return {
    kind,
    seq: seq(101),
    file: F1,
    revisions: [],
    members: [],
    holdId,
    autoMerged: false,
    envelope: null,
  };
}

function pullNote(rig: Rig, note: PresentedEntry): void {
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R9"),
    path: A_MD,
    content: "restored",
  });
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  rig.input({
    kind: "response",
    response: page(rig.counter(), [note], { end: pos(101) }),
  });
}

test("decision BC (seed 53): restoring a hold on the user's own delete ends the file's refusal item and refused move, so the file is fetched", () => {
  const holdId = "H1" as HoldId;
  const rig = deleteHeldAfterRefusedMove(holdId);
  pullNote(rig, resolvedNote("hold-resolved", holdId));
  assert.deepEqual(rig.snapshot().missing, [], "the missing item ended");
  assert.deepEqual(rig.snapshot().blocked, [], "the refusal item ended");
  assert.ok(!rig.queue().some((q) => q.kind === "move"), "the refused move ended");
  const at = rig.bindingOf(F1);
  assert.ok(at !== undefined);
  assert.equal(at.needsCurrent, false, "fetched");
  assert.equal(rig.read(at.path), "restored");
});

test("decision BC near miss: a conflict note naming the hold keeps the file's refusal item and move", () => {
  const holdId = "H1" as HoldId;
  const rig = deleteHeldAfterRefusedMove(holdId);
  pullNote(rig, resolvedNote("conflict-note", holdId));
  assert.equal(itemsAt(rig, SHARED).length, 1, "the item stands");
  assert.ok(
    rig.queue().some((q) => q.kind === "move"),
    "the move stands",
  );
});

test("decision BC near miss: a hold-resolved note for another hold changes nothing", () => {
  const rig = deleteHeldAfterRefusedMove("H1" as HoldId);
  pullNote(rig, resolvedNote("hold-resolved", "H2" as HoldId));
  assert.equal(itemsAt(rig, SHARED).length, 1, "the item stands");
  assert.ok(
    rig.snapshot().missing.some((m) => m.holdId === ("H1" as HoldId)),
    "the missing item stands",
  );
});
