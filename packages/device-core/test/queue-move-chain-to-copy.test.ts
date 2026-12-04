/**
 * FR-030, FR-026 (seed 778): an edit of F ends as conflict copy G while two moves of the file wait.
 * Both go to G. The first takes G's revision; the second starts at the first's target, which no
 * revision names, and kept the original's, which G never had: sent so, once the first was refused,
 * it was answered `base-unknown`. Every move that goes to the copy takes the copy's revision.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type OperationId,
  type QueueFileRef,
  type QueueItem,
  type RevisionRef,
  toSafeCount,
} from "@obsidockd/protocol";
import { resolveSuccessors } from "#src/queue/base-resolution.js";
import { F1, fileId, hashOf, path, rev } from "./harness.js";

const G1 = fileId("G1");
const COPY = path("notes/a (conflict).md");

function item(n: number, kind: QueueItem["kind"], target: QueueItem["target"]): QueueItem {
  return {
    operationId: `op${n}` as OperationId,
    position: toSafeCount(n),
    kind,
    target,
    status: "recorded",
    base: rev("R1"),
    contentHash: null,
    contentSize: null,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: toSafeCount(0),
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
}

function move(n: number, from: string, to: string, kind: "move" | "folder-move" = "move") {
  const target: QueueFileRef = { kind: "file", file: F1 };
  const toPath = path(to);
  const derivedFromPath = path(from);
  return item(n, kind, {
    kind: "members",
    members: [{ target, base: rev("R1"), toPath, derivedFromPath }],
  });
}

const member = (i: QueueItem | undefined) =>
  i?.target.kind === "members" ? i.target.members[0] : undefined;

const toCopy = (revision: RevisionRef | null = rev("RG")) => ({
  file: G1,
  revision,
  hash: hashOf("x"),
  path: COPY,
  from: F1,
});

const edit = item(1, "edit", { kind: "file", file: F1 });

test("seed 778: a second move that goes to the copy takes the copy's revision, not the original's", () => {
  const [first, second] = resolveSuccessors(
    [edit, move(2, COPY, "notes/b.md"), move(3, "notes/b.md", "notes/c.md")],
    edit,
    toCopy(),
  );
  for (const changed of [first, second]) {
    assert.deepEqual(member(changed)?.target, { kind: "file", file: G1 });
    assert.deepEqual(member(changed)?.base, rev("RG"));
    assert.deepEqual(changed?.base, rev("RG"), "a single move's base follows its member");
  }
});

test("seed 778: the same for a member of a folder move", () => {
  const [changed] = resolveSuccessors(
    [edit, move(2, "notes/b.md", "work/b.md", "folder-move")],
    edit,
    toCopy(),
  );
  assert.deepEqual(member(changed)?.base, rev("RG"));
});

test("near miss: a move that stays on its file keeps its base", () => {
  const ack = { file: F1, revision: rev("R2"), hash: hashOf("x"), path: path("notes/a.md") };
  const [changed] = resolveSuccessors([edit, move(2, "notes/b.md", "notes/c.md")], edit, ack);
  assert.deepEqual(member(changed)?.base, rev("R1"));
});

test("near miss: an outcome that names no revision gives none", () => {
  const items = [edit, move(2, "notes/b.md", "notes/c.md")];
  const [changed] = resolveSuccessors(items, edit, toCopy(null));
  assert.deepEqual(member(changed)?.base, rev("R1"));
});

test("near miss: a move already sent never changes", () => {
  const sent: QueueItem = { ...move(2, "notes/b.md", "notes/c.md"), status: "sent" };
  assert.deepEqual(resolveSuccessors([edit, sent], edit, toCopy()), []);
});
