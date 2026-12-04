/**
 * A move queued behind a committed folder move that skipped its file (FR-026, SP-107, FR-049).
 *
 * The user saves a new file, renames its folder, then renames the file again. The last move names
 * the queued create, so it has no base (SP-037), and waits for the folder move before it. The server
 * commits the folder move and skips the file, because another device moved it first. Neither the
 * acknowledgement nor the folder move's entry then names a revision of the file. Before the fix the
 * move kept no base, so it was never sent or refused, and the file, marked `needsCurrent`, was never
 * fetched because a move of it was queued: the device reported "syncing" for ever. The move keeps
 * the base held before the folder move, as behind a move answered `move-stale`, so the server
 * decides it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  FileId,
  OperationResult,
  PresentedEntry,
  SequencedRequest,
  VaultPath,
} from "@obsidockd/protocol";
import {
  A_MD,
  binding,
  C1,
  C2,
  C3,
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

type Op = Extract<SequencedRequest, { kind: "push" }>["operations"][number];

const FX = fileId("FX");
const X_MD = path("notes/x.md");
const A_NEW = path("archive/a.md");
const X_NEW = path("archive/x.md");
const Y_NEW = path("archive/y.md");
const THEIRS = path("theirs/x.md");

function answer(rig: Rig, results: OperationResult[], at: number): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(at)) });
}

function pulled(rig: Rig, entries: PresentedEntry[]): void {
  const start = rig.snapshot().state.cursor ?? pos(100);
  rig.input({ kind: "response", response: page(rig.counter(), entries, { start }) });
}

function ops(rig: Rig, kind: Op["kind"]): Op[] {
  const all = rig.sent.flatMap((r) => (r.kind === "push" ? r.operations : []));
  return all.filter((o) => o.kind === kind);
}

/** The folder move's entry, with the members it moved. */
function folderEntry(
  at: number,
  members: readonly (readonly [FileId, VaultPath, VaultPath, string])[],
): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(at),
    file: null,
    revisions: members.map(([file, , to, content]) => ({
      file,
      revision: rev(`M${file}`),
      hash: hashOf(content),
      size: text(content).length,
      path: to,
      state: "live" as const,
      changes: ["path" as const],
      role: "current" as const,
    })),
    members: members.map(([file, from, to]) => ({
      file,
      revision: rev(`M${file}`),
      fromPath: from,
      toPath: to,
    })),
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

/** Another device changed FX and moved it from notes/x.md. */
const theirMove = (at: number) =>
  entry({
    seq: at,
    kind: "move",
    file: FX,
    revision: "RT",
    path: THEIRS,
    content: C3,
    changes: ["path", "content"],
  });

function rigWith(based: boolean, excluded: VaultPath[] = []): Rig {
  const bound = binding({ fileId: FX, path: X_MD, base: rev("RX"), baseHash: hashOf(C2) });
  const rig = Rig.synced(
    { capabilities: { rules: { excludedFolders: excluded } } },
    based ? [bound] : [],
  );
  if (based) rig.vault.seedFile(X_MD, text(C2));
  rig.respondTransfer = serveContents(new Map([["RT", C3]]), {
    revision: rev("RT"),
    path: THEIRS,
    content: C3,
  });
  return rig.ready();
}

function renames(rig: Rig): void {
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  rig.vault.userRename(X_NEW, Y_NEW);
  rig.deliverEvents();
}

/**
 * Folder move notes -> archive, move archive/x.md -> archive/y.md, recorded behind the queued create
 * of x (`based` false), whose acknowledgement and entry arrive, or on a file the device already has
 * (`based` true, the near miss: its moves have a base from the start).
 */
function chain(
  options: { based?: boolean; excluded?: VaultPath[]; first?: PresentedEntry[] } = {},
): Rig {
  const rig = rigWith(options.based === true, options.excluded);
  if (options.based === true) {
    renames(rig);
    return rig;
  }
  rig.vault.userSave(X_MD, text(C2));
  rig.deliverEvents();
  renames(rig);
  const create = ops(rig, "create")[0] as Op;
  answer(
    rig,
    [
      {
        operationId: create.operationId,
        outcome: "committed",
        revision: rev("RX"),
        contentHash: hashOf(C2),
        position: pos(101),
        file: FX,
        currentPath: X_MD,
      },
    ],
    101,
  );
  pulled(rig, [
    entry({ seq: 101, kind: "create", file: FX, revision: "RX", path: X_MD, content: C2 }),
    ...(options.first ?? []),
  ]);
  return rig;
}

/** The folder move commits and skips the given members. */
function commitFolderMove(rig: Rig, at: number, skippedMembers: FileId[]): void {
  const fm = ops(rig, "folder-move")[0];
  assert.ok(fm?.kind === "folder-move", "the folder move is sent once the create is acknowledged");
  answer(
    rig,
    [
      {
        operationId: fm.operationId,
        outcome: "committed",
        revision: rev(`M${F1}`),
        position: pos(at),
        file: F1,
        currentPath: A_NEW,
        skippedMembers,
      },
    ],
    at,
  );
}

const f1Moved = (at: number) => folderEntry(at, [[F1, A_MD, A_NEW, C1]]);

/** The move of FX is sent with the create's revision, and answered `move-stale`. */
function decided(rig: Rig): void {
  const move = ops(rig, "move")[0];
  assert.ok(move?.kind === "move", "the queued move is sent");
  assert.equal(move.file, FX);
  assert.equal(move.toPath, Y_NEW);
  assert.deepEqual(move.base, rev("RX"), "the base held before the folder move");
  answer(
    rig,
    [{ operationId: move.operationId, outcome: "move-stale", file: FX, currentPath: THEIRS }],
    103,
  );
  rig.answerPulls(pos(103));
}

function settledAtTheirs(rig: Rig): void {
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(FX)?.path, THEIRS);
  assert.equal(rig.bindingOf(FX)?.needsCurrent, false, "the file was fetched");
  assert.equal(rig.read(THEIRS), C3);
  assert.equal(rig.read(Y_NEW), null);
}

test("FR-026, SP-107: pulled first: a move behind a folder move that skipped its file is sent, and the file fetched", () => {
  const rig = chain({ first: [theirMove(102)] });
  commitFolderMove(rig, 103, [FX]);
  pulled(rig, [f1Moved(103)]);
  decided(rig);
  settledAtTheirs(rig);
});

test("FR-026, SP-107: the same when another device deleted the file first: its content stays until the delete arrives", () => {
  const rig = chain();
  commitFolderMove(rig, 103, [FX]);
  pulled(rig, [f1Moved(103)]);
  const move = ops(rig, "move")[0];
  assert.ok(move?.kind === "move", "the queued move is sent");
  assert.deepEqual(move.base, rev("RX"));
  answer(rig, [{ operationId: move.operationId, outcome: "move-stale", file: FX }], 103);
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.read(Y_NEW), C2, "nothing is removed before the journaled delete");
});

for (const based of [false, true]) {
  const name = based ? "near miss: a file the device already had" : "FR-026, SP-107: a new file";

  test(`${name}: the pulled move at the same time ends with the file where the server has it`, () => {
    const rig = chain({ based });
    commitFolderMove(rig, 103, [FX]);
    pulled(rig, [theirMove(102), f1Moved(103)]);
    decided(rig);
    settledAtTheirs(rig);
  });

  test(`${name}: a local file at the server's path keeps the fetch waiting and is not written over`, () => {
    const rig = chain({ based });
    rig.vault.userSave(THEIRS, text("the user's own file"));
    commitFolderMove(rig, 103, [FX]);
    pulled(rig, [theirMove(102), f1Moved(103)]);
    decided(rig);
    rig.deliverEvents();
    assert.equal(rig.read(THEIRS), "the user's own file");
    assert.equal(
      rig.read(Y_NEW),
      C3,
      "the file waits where it is, with the content the server has",
    );
    assert.ok(!rig.queue().some((q) => q.kind === "move" || q.kind === "folder-move"));
    const waits = rig.snapshot().blocked.filter((b) => b.fileId === FX);
    assert.deepEqual(
      waits.map((b) => b.targetPath),
      [THEIRS],
    );
    assert.equal(rig.bindingOf(FX)?.needsCurrent, true);
  });

  test(`${name}: nothing is fetched where this device excludes the server's path`, () => {
    const rig = chain({ based, excluded: [path("theirs")] });
    commitFolderMove(rig, 103, [FX]);
    pulled(rig, [theirMove(102), f1Moved(103)]);
    decided(rig);
    assert.deepEqual(rig.queue(), []);
    assert.equal(rig.read(THEIRS), C2, "the held bytes move there (decision H)");
    assert.deepEqual(
      rig.snapshot().exclusions.map((e) => [e.fileId, e.path]),
      [[FX, THEIRS]],
    );
  });
}

test("near miss: a member the folder move did move waits for the revision its entry states", () => {
  const rig = chain();
  commitFolderMove(rig, 102, []);
  assert.equal(ops(rig, "move").length, 0, "no older base is given to it");
  const item = rig.queue().find((q) => q.kind === "move");
  assert.equal(item?.base, null);
  pulled(rig, [
    folderEntry(102, [
      [F1, A_MD, A_NEW, C1],
      [FX, X_MD, X_NEW, C2],
    ]),
  ]);
  const move = ops(rig, "move")[0];
  assert.ok(move?.kind === "move", "the move is sent");
  assert.deepEqual(move.base, rev(`M${FX}`));
});
