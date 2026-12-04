/**
 * The pulled entry of a folder move gives a queued move of a member its base whichever branch the
 * member takes (FR-026, FR-033; seed 259 at 229 actions, `no-quiescence`).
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
  C1,
  C2,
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
  text,
} from "./harness.js";

type Op = Extract<SequencedRequest, { kind: "push" }>["operations"][number];

const FX = fileId("FX");
const X_MD = path("notes/x.md");
const A_NEW = path("archive/a.md");
const X_NEW = path("archive/x.md");
const Y_NEW = path("archive/y.md");

function answer(rig: Rig, results: OperationResult[], at: number): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(at)) });
}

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

function sentOps(rig: Rig): Op[] {
  return rig.sent.flatMap((r) => (r.kind === "push" ? r.operations : []));
}

/** The queued create x is acknowledged; the folder move and the move of x are still queued. */
function chain(): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(X_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  rig.vault.userRename(X_NEW, Y_NEW);
  rig.deliverEvents();
  const create = rig.lastOps().find((o) => o.kind === "create") as Op;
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
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, kind: "create", file: FX, revision: "RX", path: X_MD, content: C2 }),
    ]),
  });
  return rig;
}

/** The folder move commits naming F1 only, and its entry arrives carrying FX's revision too. */
function deliverFolderMove(rig: Rig, fxContent = C2, fxTo = X_NEW): void {
  const fm = sentOps(rig).find((o) => o.kind === "folder-move");
  assert.ok(fm?.kind === "folder-move", "the folder move is sent once the create is acknowledged");
  answer(
    rig,
    [
      {
        operationId: fm.operationId,
        outcome: "committed",
        revision: rev(`M${F1}`),
        position: pos(102),
        file: F1,
        currentPath: A_NEW,
        skippedMembers: [],
      },
    ],
    102,
  );
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      [
        folderEntry(102, [
          [F1, A_MD, A_NEW, C1],
          [FX, X_MD, fxTo, fxContent],
        ]),
      ],
      { start: rig.snapshot().state.cursor ?? pos(101) },
    ),
  });
}

test("FR-026: a queued move of a member whose local file is gone takes its base from the folder move's entry", () => {
  const rig = chain();
  // The user deletes the file: the member has no local file, unacknowledged work and a queued move.
  rig.vault.userDelete(Y_NEW);
  rig.deliverEvents();
  deliverFolderMove(rig);
  const move = sentOps(rig).find((o) => o.kind === "move");
  assert.ok(move?.kind === "move", "the move is sent");
  assert.equal(move.file, FX);
  assert.deepEqual(move.base, rev(`M${FX}`), "the move names the folder move's revision of FX");
});

test("FR-026 near miss: a member with a local file still gives the queued move its base", () => {
  const rig = chain();
  deliverFolderMove(rig);
  const move = sentOps(rig).find((o) => o.kind === "move");
  assert.ok(move?.kind === "move", "the move is sent");
  assert.deepEqual(move.base, rev(`M${FX}`));
});

test("FR-026 near miss: a member whose local file is gone gets no base from an entry that left it elsewhere", () => {
  const rig = chain();
  rig.vault.userDelete(Y_NEW);
  rig.deliverEvents();
  deliverFolderMove(rig, C2, path("archive/other.md"));
  const move = rig.queue().find((q) => q.kind === "move");
  assert.ok(move !== undefined);
  assert.equal(move.base, null, "no revision at the path the user moved from, so no base");
});

test("FR-026: a member whose local file is gone takes the base for its move from an entry with other content", () => {
  const rig = chain();
  rig.vault.userDelete(Y_NEW);
  rig.deliverEvents();
  deliverFolderMove(rig, C1);
  const move = rig.queue().find((q) => q.kind === "move");
  assert.ok(move !== undefined);
  assert.deepEqual(move.base, rev(`M${FX}`), "a move changes no content: the path alone decides");
});
