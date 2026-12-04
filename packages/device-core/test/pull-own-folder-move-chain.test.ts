/**
 * FR-026, FR-052: operations recorded behind the device's own folder move. Its acknowledgement names
 * one member's revision only (wire-protocol 4.2), and no content, so the items recorded on its
 * members since take the move's revisions from its pulled entry, as for a single own move
 * (`rebaseOnOwnMove`). Without that a folder renamed twice moves on the server with its first member
 * alone, and a member deleted after the rename comes back.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry, RevisionRef, SequencedRequest } from "@obsidockd/protocol";
import {
  A_MD,
  binding,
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
  text,
} from "./harness.js";

const F2 = fileId("F2");
const B_MD = path("notes/b.md");
const NOTES = path("notes");
const MID = path("mid");
const LAST = path("last");

type Op = Extract<SequencedRequest, { kind: "push" }>["operations"][number];

interface Moved {
  readonly file: typeof F1;
  readonly revision: string;
  readonly from: string;
  readonly to: string;
  readonly content?: string;
}

function folderMove(seq: number, moved: readonly Moved[]): PresentedEntry {
  const plain = entry({ seq });
  return {
    ...plain,
    kind: "folder-move",
    revisions: moved.map((m) => ({
      ...(plain.revisions[0] as PresentedEntry["revisions"][number]),
      file: m.file,
      revision: rev(m.revision),
      hash: hashOf(m.content ?? C1),
      path: path(m.to),
      changes: ["path"],
    })),
    members: moved.map((m) => ({
      file: m.file,
      revision: rev(m.revision),
      fromPath: path(m.from),
      toPath: path(m.to),
    })),
  };
}

/** F1 at notes/a.md and F2 at notes/b.md; the rename of notes to mid is sent. */
function renamed(): Rig {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]).ready();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.deliverEvents();
  return rig;
}

function onlyOp(rig: Rig): Op {
  const ops = rig.lastOps();
  assert.equal(ops.length, 1);
  return ops[0] as Op;
}

function committed(rig: Rig, op: Op, seq: number, revision: string, to: string): void {
  const result = {
    operationId: op.operationId,
    outcome: "committed" as const,
    revision: rev(revision),
    position: pos(seq),
    file: F1,
    currentPath: path(to),
    skippedMembers: [],
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result], pos(seq)) });
  assert.equal(rig.lastSent().kind, "pull", "a pull follows the push");
}

function pulled(rig: Rig, entries: PresentedEntry[]): void {
  const start = rig.snapshot().state.cursor ?? pos(100);
  rig.input({ kind: "response", response: page(rig.counter(), entries, { start }) });
}

const FIRST: readonly Moved[] = [
  { file: F1, revision: "R101a", from: "notes/a.md", to: "mid/a.md" },
  { file: F2, revision: "R101b", from: "notes/b.md", to: "mid/b.md" },
];

function bases(op: Op): (RevisionRef | null)[] {
  assert.equal(op.kind, "folder-move");
  return op.kind === "folder-move" ? op.members.map((m) => m.base) : [];
}

test("a folder renamed again before its first move is acknowledged moves with every member", () => {
  const rig = renamed();
  const first = onlyOp(rig);
  rig.vault.userRenameFolder(MID, LAST);
  rig.deliverEvents();
  committed(rig, first, 101, "R101a", "mid/a.md");
  pulled(rig, [folderMove(101, FIRST)]);
  assert.deepEqual(bases(onlyOp(rig)), [rev("R101a"), rev("R101b")]);
});

test("three renames queued: each goes on from the one before, for every member", () => {
  const rig = renamed();
  const first = onlyOp(rig);
  rig.vault.userRenameFolder(MID, path("third"));
  rig.deliverEvents();
  rig.vault.userRenameFolder(path("third"), LAST);
  rig.deliverEvents();
  committed(rig, first, 101, "R101a", "mid/a.md");
  pulled(rig, [folderMove(101, FIRST)]);
  const second = onlyOp(rig);
  assert.deepEqual(bases(second), [rev("R101a"), rev("R101b")]);
  committed(rig, second, 102, "R102a", "third/a.md");
  pulled(rig, [
    folderMove(102, [
      { file: F1, revision: "R102a", from: "mid/a.md", to: "third/a.md" },
      { file: F2, revision: "R102b", from: "mid/b.md", to: "third/b.md" },
    ]),
  ]);
  assert.deepEqual(bases(onlyOp(rig)), [rev("R102a"), rev("R102b")]);
});

test("a member renamed on alone goes on from the folder move's revision of it", () => {
  const rig = renamed();
  const first = onlyOp(rig);
  rig.vault.userRename(path("mid/b.md"), path("alone.md"));
  rig.deliverEvents();
  committed(rig, first, 101, "R101a", "mid/a.md");
  pulled(rig, [folderMove(101, FIRST)]);
  const move = onlyOp(rig);
  assert.ok(move.kind === "move" && move.file === F2);
  assert.deepEqual(move.base, rev("R101b"));
});

test("a member deleted after the rename is deleted on the folder move's revision of it", () => {
  for (const [file, revision] of [
    [F1, "R101a"],
    [F2, "R101b"],
  ] as const) {
    const rig = renamed();
    const first = onlyOp(rig);
    rig.vault.userDelete(path(file === F1 ? "mid/a.md" : "mid/b.md"));
    rig.deliverEvents();
    committed(rig, first, 101, "R101a", "mid/a.md");
    pulled(rig, [folderMove(101, FIRST)]);
    const del = onlyOp(rig);
    assert.ok(del.kind === "delete" && del.file === file);
    assert.deepEqual(del.base, rev(revision));
  }
});

// Near misses: these hold with and without the rule.

test("near miss: content another device changed keeps the second rename on its old base", () => {
  const rig = renamed();
  const first = onlyOp(rig);
  rig.vault.userRenameFolder(MID, LAST);
  rig.deliverEvents();
  committed(rig, first, 101, "R101a", "mid/a.md");
  pulled(rig, [folderMove(101, [FIRST[0] as Moved, { ...(FIRST[1] as Moved), content: C2 }])]);
  assert.deepEqual(bases(onlyOp(rig))[1], rev("R1"));
});

test("near miss: another device's folder move gives no queued move a base", () => {
  const rig = renamed();
  const first = onlyOp(rig);
  rig.vault.userRenameFolder(MID, LAST);
  rig.deliverEvents();
  // The device's own move is lost on the way, and another device moved F2 to the same path.
  rig.input({ kind: "connection-lost" });
  rig.input({ kind: "timer", purpose: "retry", effect: null as never });
  const again = onlyOp(rig);
  assert.equal(again.operationId, first.operationId);
  const stale = {
    operationId: again.operationId,
    outcome: "move-stale" as const,
    file: F1,
    currentPath: A_MD,
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [stale], pos(101)) });
  pulled(rig, [folderMove(101, [{ ...(FIRST[1] as Moved), revision: "X101" }])]);
  const second = rig.queue().find((q) => q.kind === "folder-move");
  const members = second?.target.kind === "members" ? second.target.members : [];
  assert.ok(members.every((m) => m.base?.revision !== "X101"));
});

test("near miss: an edit of a member behind the folder move keeps the base it was made on", () => {
  const rig = renamed();
  const first = onlyOp(rig);
  rig.vault.userSave(path("mid/b.md"), text(C2));
  rig.deliverEvents();
  committed(rig, first, 101, "R101a", "mid/a.md");
  pulled(rig, [folderMove(101, FIRST)]);
  const edit = onlyOp(rig);
  assert.ok(edit.kind === "edit" && edit.file === F2);
  assert.deepEqual(edit.base, rev("R1"));
});
