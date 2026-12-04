/**
 * A move recorded on a queued create behind a folder move of several files (FR-026; seed 513 at
 * 43 actions, `no-quiescence`).
 *
 * A move recorded while its file is still a queued create has no base. FR-026 gives it the revision
 * of the operation before it once that revision is at the path the user moved the file from. When
 * that operation is a folder move of several files, its acknowledgement names only one member's
 * revision and path, so the move learns its base only from the folder move's pulled entry. Before
 * the fix the entry left the base null, the move was never sendable and never refused, and the
 * device stayed busy for ever.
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

/** Records create x, folder move notes -> archive, move archive/x.md -> archive/y.md, and sends. */
function chain(): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(X_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  rig.vault.userRename(X_NEW, Y_NEW);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "folder-move", "move"],
  );
  const create = rig.lastOps().find((o) => o.kind === "create") as Op;
  assert.ok(create !== undefined, "the create is sent");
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
  // The pull after the push brings the create's own entry.
  assert.equal(rig.lastSent().kind, "pull");
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, kind: "create", file: FX, revision: "RX", path: X_MD, content: C2 }),
    ]),
  });
  return rig;
}

function sentOps(rig: Rig): Op[] {
  return rig.sent.flatMap((r) => (r.kind === "push" ? r.operations : []));
}

test("FR-026: a move recorded on a queued create takes its base from the pulled entry of the folder move before it", () => {
  const rig = chain();
  const fm = sentOps(rig).find((o) => o.kind === "folder-move");
  assert.ok(fm?.kind === "folder-move", "the folder move is sent once the create is acknowledged");
  // The acknowledgement names one member only: F1.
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
          [FX, X_MD, X_NEW, C2],
        ]),
      ],
      { start: rig.snapshot().state.cursor ?? pos(101) },
    ),
  });
  const move = sentOps(rig).find((o) => o.kind === "move");
  assert.ok(move?.kind === "move", "the move is sent");
  assert.equal(move.file, FX);
  assert.equal(move.toPath, Y_NEW);
  assert.deepEqual(move.base, rev(`M${FX}`), "the move names the folder move's revision of FX");
});

test("FR-026 near miss: a folder-move entry that left the file elsewhere gives the queued move no base", () => {
  const rig = chain();
  const fm = sentOps(rig).find((o) => o.kind === "folder-move");
  assert.ok(fm?.kind === "folder-move");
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
  // FX's revision in the entry is at another path than the one the user moved it from.
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      [
        folderEntry(102, [
          [F1, A_MD, A_NEW, C1],
          [FX, X_MD, path("archive/other.md"), C2],
        ]),
      ],
      { start: rig.snapshot().state.cursor ?? pos(101) },
    ),
  });
  const move = rig.queue().find((q) => q.kind === "move");
  assert.ok(move !== undefined);
  assert.equal(move.base, null, "no revision at the path the user moved from, so no base");
});
