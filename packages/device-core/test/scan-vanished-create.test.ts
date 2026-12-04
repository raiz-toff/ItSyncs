/**
 * A queued create whose local file vanished while the device was down (FR-042, FR-045, FR-119,
 * FR-136; owner decision F of 2026-11-22).
 *
 * The create is not cleared: its staged bytes are the user's work and keep their duty (FR-042, G6),
 * so it is still sent. No delete is inferred (FR-045). Once its acknowledgement binds the file, the
 * bound file is absent with no vault delete event, so the device records a missing item (FR-119).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import { absentCreatesOf } from "../src/queue/absent-creates.js";
import {
  A_MD,
  binding,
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
  seq,
  serveContents,
  text,
} from "./harness.js";

const G1 = fileId("G1");
const N_MD = path("notes/n.md");

/** A device that queued a create of N, went down, and lost N while it was down. */
function vanishedCreate(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
  );
  rig.crash();
  // While the device is down: the user deletes N, and the event never reaches the device.
  rig.vault.userDelete(N_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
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

test("FR-042, FR-045: a queued create whose file vanished while down is still sent, and no delete is inferred", () => {
  const rig = vanishedCreate();
  rig.boot();
  rig.answerPulls();
  const ops = rig.lastOps();
  assert.deepEqual(
    ops.map((op) => op.kind),
    ["create"],
    "the create is sent with its staged bytes",
  );
  assert.equal(rig.snapshot().queue.length, 1, "nothing else is queued");
  assert.ok(!rig.queue().some((q) => q.kind === "delete"), "no delete is inferred");
});

test("FR-119: once the create binds its file, the absent local file is a missing item", () => {
  const rig = vanishedCreate();
  rig.boot();
  rig.answerPulls();
  const [create] = rig.lastOps();
  assert.equal(create?.kind, "create");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [committedCreate(create?.operationId as string)]),
  });
  rig.answerPulls(pos(101));
  const snapshot = rig.snapshot();
  assert.equal(snapshot.queue.length, 0, "the acknowledged create is cleared");
  assert.equal(rig.bindingOf(G1)?.path, N_MD, "the server file is bound at the create's path");
  assert.equal(rig.read(N_MD), null, "the local file stays absent");
  assert.deepEqual(snapshot.missing, [{ fileId: G1, path: N_MD, holdId: null }]);
  assert.ok(
    !rig.sent.some((r) => r.kind === "push" && r.operations.some((o) => o.kind === "delete")),
  );
});

test("FR-119, FR-030: a vanished create answered conflict-copy binds the copy at its server path, missing", () => {
  const rig = vanishedCreate();
  rig.boot();
  rig.answerPulls();
  const [create] = rig.lastOps();
  const copyPath = path("notes/n-RC.md");
  const other = fileId("F9");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: create?.operationId as never,
        outcome: "conflict-copy",
        copy: { file: G1, path: copyPath, revision: rev("RC") },
        contentHash: hashOf(C2),
        position: pos(101),
        file: other,
      },
    ]),
  });
  rig.answerPulls(pos(101));
  assert.equal(rig.bindingOf(G1)?.path, copyPath, "the copy is bound where the server holds it");
  assert.equal(rig.read(copyPath), null, "no local file was moved or written there");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: copyPath, holdId: null }]);
});

test("FR-119, decision AH: a create whose path a user save refilled after the scan still binds a missing file", () => {
  const rig = vanishedCreate();
  rig.boot();
  rig.answerPulls();
  const [create] = rig.lastOps();
  // The user saves N again while the create is outstanding: the file is back.
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [committedCreate(create?.operationId as string)]),
  });
  rig.answerPulls(pos(101));
  assert.equal(rig.bindingOf(G1)?.path, N_MD);
  assert.deepEqual(
    rig.snapshot().missing,
    [{ fileId: G1, path: N_MD, holdId: null }],
    "the saved file is another file, so the create's file stays missing",
  );
});

test("FR-119: a create whose file is present at the scan binds with no missing item", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.boot();
  rig.answerPulls();
  const [create] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [committedCreate(create?.operationId as string)]),
  });
  rig.answerPulls(pos(101));
  assert.equal(rig.bindingOf(G1)?.path, N_MD);
  assert.deepEqual(rig.snapshot().missing, []);
});

/**
 * Seed 83 (mixed, 78 actions), device B: the server places another file X at the vanished create's
 * path and the device writes it there. That write is the device's own: X holds the path, its bytes
 * are never recorded as the create's, and the create, once acknowledged, binds a missing file.
 */
function writtenOverVanished(): Rig {
  const rig = vanishedCreate();
  const X = fileId("X1");
  rig.respondTransfer = serveContents(new Map([["R101", C3]]));
  rig.boot();
  // The create waits (`retry-later`), and the pull brings X at N's path, which is free.
  const [create] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: create?.operationId as never, outcome: "retry-later" },
    ]),
  });
  const created = entry({ seq: 101, file: X, path: N_MD, content: C3, kind: "create" });
  rig.input({ kind: "response", response: page(rig.counter(), [created]) });
  rig.run();
  rig.deliverEvents();
  // A restart: the startup scan finds a file at the create's path (FR-136).
  rig.crash();
  rig.boot();
  rig.deliverEvents();
  rig.run();
  return rig;
}

test("FR-119, FR-130: a pulled file the device writes at a vanished create's path is never that create's edit", () => {
  const rig = writtenOverVanished();
  assert.equal(rig.read(N_MD), C3, "the pulled file is written at the free path");
  assert.equal(rig.bindingOf(fileId("X1"))?.path, N_MD);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["create", hashOf(C2)]],
    "only the create, with the user's bytes; no edit holds the pulled bytes",
  );
});

test("FR-119: the vanished create acknowledged after the device wrote another file at its path binds a missing file", () => {
  const rig = writtenOverVanished();
  const create = rig.queue().find((q) => q.kind === "create");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { ...committedCreate(create?.operationId as string), position: pos(102) },
    ]),
  });
  rig.answerPulls(pos(102));
  assert.equal(rig.read(N_MD), C3, "the pulled file stays");
  assert.equal(rig.bindingOf(fileId("X1"))?.path, N_MD, "X still holds the path");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
});

test("decision AH: a user save at a vanished create's path is a new file with its own create", () => {
  const rig = vanishedCreate();
  rig.boot();
  rig.answerPulls();
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [
      ["create", hashOf(C2)],
      ["create", hashOf(C3)],
    ],
  );
});

test("FR-045: the device's own removal of the server file it wrote at a vanished create's path deletes nothing of the create", () => {
  const rig = writtenOverVanished();
  const gone = entry({ seq: 102, file: fileId("X1"), path: N_MD, content: C3, state: "deleted" });
  const [create] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: create?.operationId as never, outcome: "retry-later" },
    ]),
  });
  rig.input({
    kind: "response",
    response: page(rig.counter(), [gone], { start: pos(101) }),
  });
  rig.run();
  rig.deliverEvents();
  rig.run();
  assert.equal(rig.read(N_MD), null, "X is removed as the server deleted it");
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
    "no delete is queued for the create, whose file the user removed long before",
  );
});

test("near miss (seed 155): a create at the path of a server file whose delete is queued keeps its file when copied", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  // F1 is held only from the server. The user deletes it and saves a new file at its path.
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["delete", "create"],
  );
  rig.crash();
  rig.boot();
  rig.answerPulls();
  const ops = rig.lastOps();
  const create = ops.find((op) => op.kind === "create");
  const copyPath = path("notes/a-RC.md");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      ops.map((op) =>
        op === create
          ? {
              operationId: op.operationId,
              outcome: "conflict-copy" as const,
              copy: { file: G1, path: copyPath, revision: rev("RC") },
              contentHash: hashOf(C2),
              position: pos(101),
              file: fileId("F9"),
            }
          : { operationId: op.operationId, outcome: "retry-later" as const },
      ),
    ),
  });
  assert.deepEqual(rig.snapshot().missing, [], "the user's file is there, so nothing is missing");
});

/** The members of the one folder move queued, as `[target kind, target path]`. */
function folderMoveMembers(rig: Rig): [string, string][] {
  const moves = rig.queue().filter((q) => q.kind === "folder-move");
  assert.equal(moves.length, 1, "one folder move is queued");
  const target = moves[0]?.target;
  assert.ok(target?.kind === "members");
  return target.members.map((m) => [m.target.kind, m.toPath]);
}

test("FR-045, FR-119: a folder move leaves out a queued create whose file the startup scan found absent (seed 351)", () => {
  const rig = vanishedCreate();
  rig.boot();
  rig.answerPulls();
  // The user renames the folder: only notes/a.md is there to move.
  rig.vault.userRenameFolder(path("notes"), path("moved"));
  rig.deliverEvents();
  assert.deepEqual(
    folderMoveMembers(rig),
    [["file", "moved/a.md"]],
    "the user moved only the file that was there",
  );
  const create = rig.queue().find((q) => q.kind === "create");
  assert.ok(create !== undefined, "the create is still queued");
  assert.ok(!rig.queue().some((q) => q.kind === "delete"), "no delete is inferred");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [committedCreate(create.operationId)]),
  });
  assert.equal(rig.bindingOf(G1)?.path, N_MD, "the server file is bound where it was created");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
  assert.equal(rig.read(path("moved/n.md")), null);
});

test("FR-033: a folder move takes along a queued create whose file is there", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.boot();
  rig.answerPulls();
  rig.vault.userRenameFolder(path("notes"), path("moved"));
  rig.deliverEvents();
  assert.deepEqual(folderMoveMembers(rig).sort(), [
    ["file", "moved/a.md"],
    ["queued", "moved/n.md"],
  ]);
  assert.equal(rig.read(path("moved/n.md")), C2);
});

test("FR-033, FR-136: a folder renamed before the startup scan listed the vault takes its queued create along", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  // The rename lands before the scan's listing, and its event waits behind the scan.
  rig.boot((effect) => effect.kind === "vault-list");
  rig.vault.userRenameFolder(path("notes"), path("moved"));
  rig.deliverEvents();
  rig.answerPulls();
  rig.deliverEvents();
  assert.deepEqual(folderMoveMembers(rig).sort(), [
    ["file", "moved/a.md"],
    ["queued", "moved/n.md"],
  ]);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "folder-move"],
    "the moved file is not recorded as a second create",
  );
});

// Seed 101: the device wrote a server file at the vanished create's path, and removed it again
// when that file's delete arrived, across a restart. The vault's report of that removal reached the
// device while its startup scan ran. A delete event puts no file at a path, so the create is still
// absent there, and the event is never the user's delete of the create (FR-045).
// Decision AZ (2026-11-28): the device's own removal echo is marked own since 348d7e0, so the event
// here is the echo of a removal the device applied itself (`ownRemoves`), so it arrives marked
// `own: true`; an unmarked delete is the user's (next test).
test("FR-045, FR-119: a delete event received during the scan leaves the create absent, and deletes nothing", () => {
  const rig = vanishedCreate();
  rig.boot((effect) => effect.kind === "vault-list");
  rig.state = { ...rig.state, ownRemoves: [{ path: N_MD, sure: true }] };
  rig.step({
    kind: "vault-event",
    event: { kind: "delete", path: N_MD, modifiedMs: 7 as never },
  });
  rig.run();
  rig.answerPulls();
  assert.deepEqual(
    absentCreatesOf(rig.state).map((absent) => absent.path),
    [N_MD],
    "the create's file is still absent",
  );
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
    "no delete of the create is queued",
  );
});

// Decision AZ (2026-11-28; seeds 39, 933): the user's delete of the file of a queued create waits in
// the event list when the scan runs. It is the user's own (no `own` mark), so a file was there and
// the create is not found absent and the delete is recorded against it, so the file the user deleted
// is deleted once the create binds it, and no conflict copy or missing item follows.
test("decision AZ, FR-045: the user's delete of a queued create's file waiting during the scan is recorded against the create", () => {
  const rig = vanishedCreate();
  rig.boot((effect) => effect.kind === "vault-list");
  rig.step({
    kind: "vault-event",
    event: { kind: "delete", path: N_MD, modifiedMs: 7 as never },
  });
  rig.run();
  rig.answerPulls();
  assert.deepEqual(absentCreatesOf(rig.state), [], "the create is not found absent");
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((q) => q.kind),
    ["create", "delete"],
    "the user's delete is recorded after the create",
  );
  assert.deepEqual(
    queue[1]?.target,
    { kind: "queued", operationId: queue[0]?.operationId },
    "it deletes the create's file",
  );
});

// Near miss: a save received during the scan means a file is there again, and the user's later
// delete of it is taken in.
test("FR-045: a file saved again at the create's path during the scan is there, and its delete is queued", () => {
  const rig = vanishedCreate();
  rig.boot((effect) => effect.kind === "vault-list");
  rig.vault.userSave(N_MD, text(C3));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  rig.answerPulls();
  assert.deepEqual(absentCreatesOf(rig.state), [], "a file is at the path again");
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  assert.ok(
    rig.queue().some((q) => q.kind === "delete"),
    "the user's delete of the file is queued",
  );
});

/**
 * Seed 103 (mixed, 123 actions), device A: the same with a create the user had renamed before the
 * device went down, so a queued move puts the create at the path. The file vanished from there
 * while the device was down, and the device later writes a pulled server file X at the free path.
 * The user's rename decides between two files of the user's; it never makes the device's own
 * write of X the create's file.
 */
const M_MD = path("notes/m.md");

function writtenOverVanishedRenamed(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(N_MD, M_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "move"],
  );
  rig.crash();
  rig.vault.userDelete(M_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.respondTransfer = serveContents(new Map([["R101", C3]]));
  rig.boot();
  const [create] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: create?.operationId as never, outcome: "retry-later" },
    ]),
  });
  const created = entry({ seq: 101, file: fileId("X1"), path: M_MD, content: C3, kind: "create" });
  rig.input({ kind: "response", response: page(rig.counter(), [created]) });
  rig.run();
  rig.deliverEvents();
  // A restart: the startup scan finds a file at the path the create was renamed to (FR-136).
  rig.crash();
  rig.boot();
  rig.deliverEvents();
  rig.run();
  return rig;
}

test("FR-119, FR-130: a pulled file written where a renamed create's file vanished is never that create's edit", () => {
  const rig = writtenOverVanishedRenamed();
  assert.equal(rig.read(M_MD), C3, "the pulled file is written at the free path");
  assert.equal(rig.bindingOf(fileId("X1"))?.path, M_MD);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [
      ["create", hashOf(C2)],
      ["move", null],
    ],
    "the create and its move only; no edit holds the pulled bytes",
  );
});

test("FR-020: a user save over the pulled file at a renamed vanished create's path is an edit of the pulled file", () => {
  const rig = writtenOverVanishedRenamed();
  rig.vault.userSave(M_MD, text("the user's change of the pulled file"));
  rig.deliverEvents();
  rig.run();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.deepEqual(edit?.target, { kind: "file", file: fileId("X1") });
});

test("decision AH: a user save at a renamed vanished create's path, with no pulled file there, is a new file", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(N_MD, M_MD);
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(M_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  rig.vault.userSave(M_MD, text(C3));
  rig.deliverEvents();
  rig.run();
  assert.equal(
    rig.queue().find((q) => q.kind === "edit"),
    undefined,
    "no edit of the old create",
  );
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [
      ["create", hashOf(C2)],
      ["move", null],
      ["create", hashOf(C3)],
    ],
  );
});

test("near miss: a renamed create whose file is present keeps its path over nothing: a save there is the create's edit", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(N_MD, M_MD);
  rig.deliverEvents();
  rig.crash();
  rig.boot();
  rig.answerPulls();
  rig.vault.userSave(M_MD, text(C3));
  rig.deliverEvents();
  rig.run();
  const create = rig.queue().find((q) => q.kind === "create");
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.deepEqual(edit?.target, { kind: "queued", operationId: create?.operationId });
});

test("FR-018: a user rename of the pulled file at a renamed vanished create's path moves the pulled file, not the create", () => {
  const rig = writtenOverVanishedRenamed();
  const before = rig.queue().length;
  rig.vault.userRename(M_MD, path("notes/x.md"));
  rig.deliverEvents();
  rig.run();
  const added = rig.queue().slice(before);
  assert.deepEqual(
    added.map((q) => q.kind),
    ["move"],
  );
  const target = added[0]?.target;
  assert.ok(target?.kind === "members");
  assert.deepEqual(
    target.members.map((m) => [m.target, m.toPath]),
    [[{ kind: "file", file: fileId("X1") }, "notes/x.md"]],
  );
  assert.equal(rig.bindingOf(fileId("X1"))?.path, "notes/x.md");
});

test("FR-045: a user delete of the pulled file at a renamed vanished create's path deletes the pulled file, not the create", () => {
  const rig = writtenOverVanishedRenamed();
  const before = rig.queue().length;
  rig.vault.userDelete(M_MD);
  rig.deliverEvents();
  rig.run();
  const added = rig.queue().slice(before);
  assert.deepEqual(
    added.map((q) => [q.kind, q.target]),
    [["delete", { kind: "file", file: fileId("X1") }]],
  );
});

/**
 * Two queued creates, N and M; the device goes down and N vanishes. After the restart the user
 * moves M onto N's path (seed 40).
 */
function movedOntoVanished(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(M_MD, text(C3));
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(N_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  rig.vault.userRename(M_MD, N_MD);
  rig.deliverEvents();
  return rig;
}

test("FR-119: a held file the user moves onto a vanished create's path is not that create's file coming back (seed 40)", () => {
  const rig = movedOntoVanished();
  const creates = rig.queue().filter((q) => q.kind === "create");
  assert.equal(creates.length, 2);
  // A later save there is the moved file's, and still not the vanished create's file.
  rig.vault.userSave(N_MD, text("content five"));
  rig.deliverEvents();
  rig.vault.userRenameFolder(path("notes"), path("moved"));
  rig.deliverEvents();
  assert.deepEqual(
    folderMoveMembers(rig).sort(),
    [
      ["file", "moved/a.md"],
      ["queued", "moved/n.md"],
    ],
    "the folder move names each target once: the vanished create is no member",
  );
  const folderMove = rig.queue().find((q) => q.kind === "folder-move");
  assert.ok(folderMove?.target.kind === "members");
  const moved = folderMove.target.members.find((m) => m.target.kind === "queued");
  assert.ok(moved?.target.kind === "queued");
  assert.equal(moved.target.operationId, creates[1]?.operationId, "the moved file is the member");
  assert.equal(rig.read(path("moved/n.md")), "content five");
});

test("FR-119: the vanished create under a file moved onto its path still binds a missing file", () => {
  const rig = movedOntoVanished();
  const [vanished] = rig.queue().filter((q) => q.kind === "create");
  assert.ok(vanished !== undefined);
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [committedCreate(vanished.operationId)]),
  });
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
  assert.equal(rig.read(N_MD), C3, "the moved file keeps its content");
});

test("decision AH: a file the device does not hold, renamed onto a vanished create's path, is a new file", () => {
  const rig = vanishedCreate();
  rig.boot();
  rig.answerPulls();
  // Saved and renamed before the device records the save: the source is no file it holds.
  rig.vault.userSave(M_MD, text(C3));
  rig.vault.userRename(M_MD, N_MD);
  rig.deliverEvents();
  const [create] = rig.queue().filter((q) => q.kind === "create");
  assert.ok(create !== undefined);
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [committedCreate(create.operationId)]),
  });
  assert.deepEqual(
    rig.snapshot().missing,
    [{ fileId: G1, path: N_MD, holdId: null }],
    "the renamed file is another file, so the create's file stays missing",
  );
});

/**
 * Seed 542 (mixed), device A: the create's file vanished while the device was down, and the server
 * then moved a file the device holds, one it had acknowledged changes of, onto the create's path.
 * The device moved its local file there. The bytes at the path are that file's: the user's save
 * there is its edit and the user's delete there deletes it, never the absent create (FR-020,
 * FR-045, FR-119). The device sent both to the create's conflict copy and left the moved file
 * untouched on the server.
 */
const HELD = fileId("H1");
const H_MD = path("notes/h.md");

function serverMovedHeldOntoVanished(): Rig {
  const held = binding({
    fileId: HELD,
    path: H_MD,
    lastAck: { revisionId: rev("R1").revision, seq: seq(100) },
  });
  const rig = Rig.synced({}, [held]).ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(N_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  const [create] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: create?.operationId as never, outcome: "retry-later" },
    ]),
  });
  const moved = entry({
    seq: 101,
    kind: "move",
    file: HELD,
    revision: "R101",
    path: N_MD,
    changes: ["path"],
  });
  rig.input({ kind: "response", response: page(rig.counter(), [moved]) });
  rig.run();
  rig.deliverEvents();
  rig.answerPulls(pos(101));
  assert.equal(rig.bindingOf(HELD)?.path, N_MD, "the held file is where the server moved it");
  assert.equal(rig.read(N_MD), "content one");
  return rig;
}

test("FR-020, FR-119: a save over a held file the server moved onto a vanished create's path is that file's edit", () => {
  const rig = serverMovedHeldOntoVanished();
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.deepEqual(edit?.target, { kind: "file", file: HELD }, "the edit names the moved file");
  assert.equal(edit?.contentHash, hashOf(C3));
});

test("FR-045, FR-119: a delete of a held file the server moved onto a vanished create's path deletes that file", () => {
  const rig = serverMovedHeldOntoVanished();
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  const deletes = rig.queue().filter((q) => q.kind === "delete");
  assert.deepEqual(
    deletes.map((q) => q.target),
    [{ kind: "file", file: HELD }],
    "the moved file is deleted, and nothing of the absent create is",
  );
});

test("decision AH: with no file held at the vanished create's path, a save and a delete there are a new file's", () => {
  const rig = vanishedCreate();
  rig.boot();
  rig.answerPulls();
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  const creates = rig.queue().filter((q) => q.kind === "create");
  assert.equal(creates.length, 2, "the saved file has its own create");
  const last = rig.queue().at(-1);
  assert.equal(last?.kind, "delete");
  assert.deepEqual(last?.target, { kind: "queued", operationId: creates[1]?.operationId });
});
