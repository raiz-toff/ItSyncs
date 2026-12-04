/**
 * The device records durably that a queued create's file was found absent (FR-042, FR-045, FR-119,
 * FR-136; owner decisions F of 2026-11-22 and X of 2026-11-23; data-model 3.3 `foundAbsent`).
 *
 * The fact survives a restart on the create's own queue item. A file found at that path after a
 * restart is another file than the create's: it is recorded as its own new file, and its edits,
 * renames and deletes are never recorded against the absent create. The absent create is still
 * sent and binds a missing file. The fact goes only when a vault event shows a file there again.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem } from "@obsidockd/protocol";
import { C2, C3, C9, fileId, hashOf, path, pos, pushResult, Rig, rev, text } from "./harness.js";

const G1 = fileId("G1");
const N_MD = path("notes/n.md");

/** A device that queued a create of N with C2 and went down. */
function queuedCreate(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
  );
  rig.crash();
  return rig;
}

/** What the user does while the device is down: no event of it reaches the device. */
function whileDown(rig: Rig, act: () => void): void {
  act();
  rig.vault.settle();
  rig.vault.takeEvents();
}

/** The create's file vanished while down, and a start found it absent. The device is down again. */
function recordedAbsent(): Rig {
  const rig = queuedCreate();
  whileDown(rig, () => rig.vault.userDelete(N_MD));
  rig.boot();
  rig.answerPulls();
  rig.crash();
  return rig;
}

function committedCreate(operationId: string): OperationResult {
  return {
    operationId: operationId as never,
    outcome: "committed",
    revision: rev("RN"),
    contentHash: hashOf(C2),
    position: pos(101),
    file: G1,
    currentPath: N_MD,
  };
}

/** Answers the outstanding push: `create` is committed as G1 at N, everything else waits. */
function commitCreate(rig: Rig, create: QueueItem): void {
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      rig
        .lastOps()
        .map((op) =>
          op.operationId === create.operationId
            ? committedCreate(op.operationId)
            : { operationId: op.operationId, outcome: "retry-later" as const },
        ),
    ),
  });
}

function shape(queue: readonly QueueItem[]): (string | null)[][] {
  return queue.map((q) => [
    q.kind,
    q.contentHash,
    q.target.kind === "queued" ? q.target.operationId : q.target.kind,
  ]);
}

function members(rig: Rig): string[][] {
  const moves = rig.queue().filter((q) => q.kind === "folder-move");
  assert.equal(moves.length, 1, "one folder move is queued");
  const target = moves[0]?.target;
  assert.ok(target?.kind === "members");
  return target.members
    .map((m) => [m.target.kind === "queued" ? m.target.operationId : m.target.kind, m.toPath])
    .sort();
}

test("decision X: the fact that a queued create's file was found absent is durable, on the create's own queue item", () => {
  const rig = recordedAbsent();
  assert.equal(rig.queue()[0]?.foundAbsent, true, "the scan's commit recorded it");
  rig.boot();
  rig.answerPulls();
  const create = rig.queue()[0] as QueueItem;
  assert.equal(rig.lastOps()[0]?.kind, "create", "the create is still sent (decision F)");
  commitCreate(rig, create);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
});

test("decision X (seed 414): a file found at an absent create's path after a restart is a new file, and its delete is its own", () => {
  const rig = recordedAbsent();
  const first = rig.queue()[0] as QueueItem;
  whileDown(rig, () => rig.vault.userSave(N_MD, text(C3)));
  rig.boot();
  rig.answerPulls();
  const queue = rig.queue();
  assert.deepEqual(
    shape(queue),
    [
      ["create", hashOf(C2), "path"],
      ["create", hashOf(C3), "path"],
    ],
    "the file found there is its own new file, never an edit of the absent create",
  );
  const second = queue[1] as QueueItem;
  // The user deletes the file that is there: the second file, never the absent create's.
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  const deletes = rig.queue().filter((q) => q.kind === "delete");
  assert.deepEqual(
    deletes.map((q) => q.target),
    [{ kind: "queued", operationId: second.operationId }],
    "the delete names the file the user deleted",
  );
  // The absent create is still sent and binds a missing file (decision F, FR-119).
  commitCreate(rig, first);
  assert.equal(rig.bindingOf(G1)?.path, N_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
  assert.ok(
    !rig.queue().some((q) => q.kind === "delete" && q.target.kind === "file"),
    "no delete of the absent create's server file is queued",
  );
});

test("decision X (seed 275): a folder rename after a restart carries the file found there, never the absent create", () => {
  const rig = recordedAbsent();
  const first = rig.queue()[0] as QueueItem;
  whileDown(rig, () => rig.vault.userSave(N_MD, text(C3)));
  rig.boot();
  rig.answerPulls();
  const second = rig.queue()[1] as QueueItem;
  assert.equal(second?.kind, "create", "the file found there is its own new file");
  rig.vault.userRenameFolder(path("notes"), path("moved"));
  rig.deliverEvents();
  assert.deepEqual(
    members(rig),
    [
      [second.operationId, "moved/n.md"],
      ["file", "moved/a.md"],
    ].sort(),
    "the user moved the files that were there; the absent create was never in the folder",
  );
  commitCreate(rig, first);
  assert.equal(rig.bindingOf(G1)?.path, N_MD, "the absent create binds where it was created");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
});

test("decision X: a save of the file found at an absent create's path, made while the startup scan runs, is still not the create's", () => {
  const rig = recordedAbsent();
  whileDown(rig, () => rig.vault.userSave(N_MD, text(C3)));
  rig.boot((effect) => effect.kind === "vault-list");
  rig.vault.userSave(N_MD, text(C9));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  rig.answerPulls();
  const queue = rig.queue();
  assert.equal(queue[0]?.foundAbsent, true, "the create is still recorded absent");
  assert.deepEqual(
    queue.map((q) => [q.kind, q.target.kind]),
    [
      ["create", "path"],
      ["create", "path"],
    ],
  );
  assert.equal(queue[1]?.contentHash, hashOf(C9), "the new file holds what the user saved");
});

test("decision X: at a later restart an edit of the file found there is that file's edit", () => {
  const rig = recordedAbsent();
  whileDown(rig, () => rig.vault.userSave(N_MD, text(C3)));
  rig.boot();
  rig.answerPulls();
  const second = rig.queue()[1] as QueueItem;
  rig.crash();
  whileDown(rig, () => rig.vault.userSave(N_MD, text(C9)));
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(shape(rig.queue()), [
    ["create", hashOf(C2), "path"],
    ["create", hashOf(C3), "path"],
    ["edit", hashOf(C9), second?.operationId],
  ]);
});

test("near miss: a create whose file is there at the restart is never recorded absent, and a save made while down is its edit", () => {
  const rig = queuedCreate();
  rig.boot();
  rig.answerPulls();
  const create = rig.queue()[0] as QueueItem;
  assert.notEqual(create.foundAbsent, true, "the file is there");
  rig.crash();
  whileDown(rig, () => rig.vault.userSave(N_MD, text(C3)));
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(shape(rig.queue()), [
    ["create", hashOf(C2), "path"],
    ["edit", hashOf(C3), create.operationId],
  ]);
  rig.vault.userRenameFolder(path("notes"), path("moved"));
  rig.deliverEvents();
  assert.deepEqual(
    members(rig),
    [
      [create.operationId, "moved/n.md"],
      ["file", "moved/a.md"],
    ].sort(),
    "the create's file moved with the folder",
  );
});

test("decision AH: the fact is not cleared when a file is saved at the path before the restart; the saved file is a new file", () => {
  const rig = recordedAbsent();
  rig.boot();
  rig.answerPulls();
  const create = rig.queue()[0] as QueueItem;
  // The user saves N again while the device runs: a new file, never the create's file back.
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(shape(rig.queue()), [
    ["create", hashOf(C2), "path"],
    ["create", hashOf(C3), "path"],
  ]);
  assert.equal(rig.queue()[0]?.foundAbsent, true, "the durable fact stays");
  rig.crash();
  whileDown(rig, () => rig.vault.userSave(N_MD, text(C9)));
  rig.boot();
  rig.answerPulls();
  assert.equal(rig.queue()[0]?.foundAbsent, true, "the fact is still there after the restart");
  assert.ok(
    rig
      .queue()
      .every(
        (q) =>
          q.kind !== "edit" ||
          q.target.kind !== "queued" ||
          q.target.operationId !== create.operationId,
      ),
    "no edit is recorded against the absent create",
  );
  commitCreate(rig, create);
  assert.deepEqual(
    rig.snapshot().missing.map((m) => m.path),
    [N_MD],
    "the absent create's file is missing",
  );
});

test("near miss: a delete event at an absent create's path after a restart still deletes nothing", () => {
  const rig = recordedAbsent();
  rig.boot();
  rig.answerPulls();
  rig.step({ kind: "vault-event", event: { kind: "delete", path: N_MD, modifiedMs: 1 } as never });
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
  );
  assert.equal(rig.queue()[0]?.foundAbsent, true);
});

test("crash safety: a crash after the file came back and before the fact was cleared loses nothing: the file is a new file", () => {
  const rig = recordedAbsent();
  rig.boot();
  rig.answerPulls();
  // The save's event reaches the device, which crashes before it commits anything for it.
  rig.vault.userSave(N_MD, text(C3));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.crash();
  assert.equal(rig.queue()[0]?.foundAbsent, true, "the fact was not cleared");
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(
    shape(rig.queue()),
    [
      ["create", hashOf(C2), "path"],
      ["create", hashOf(C3), "path"],
    ],
    "both versions of the user's are queued; no delete or move is made",
  );
});

test("decision X: the absent create's bound file stays missing across a restart while the file found there holds its path", () => {
  const rig = recordedAbsent();
  const first = rig.queue()[0] as QueueItem;
  whileDown(rig, () => rig.vault.userSave(N_MD, text(C3)));
  rig.boot();
  rig.answerPulls();
  const second = rig.queue()[1] as QueueItem;
  commitCreate(rig, first);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
  rig.crash();
  whileDown(rig, () => rig.vault.userSave(N_MD, text(C9)));
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(
    rig.snapshot().missing,
    [{ fileId: G1, path: N_MD, holdId: null }],
    "the file at the path is the second file's, so the first is still missing",
  );
  assert.deepEqual(
    shape(rig.queue()),
    [
      ["create", hashOf(C3), "path"],
      ["edit", hashOf(C9), second.operationId],
    ],
    "the save made while down is the second file's edit, never an edit of the missing file",
  );
});

test("decision AH: a file saved at an absent create's path while the device runs is a new file, and the mark stays", () => {
  const rig = recordedAbsent();
  rig.boot();
  rig.answerPulls();
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(shape(rig.queue()), [
    ["create", hashOf(C2), "path"],
    ["create", hashOf(C3), "path"],
  ]);
  assert.equal(rig.queue()[0]?.foundAbsent, true, "nothing clears the mark");
});
