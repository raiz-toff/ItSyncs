/** Moves out of the synced set (T141: FR-033, FR-044, FR-045). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Operation,
  type OperationResult,
  OUTSIDE_SYNCED_SET_REASON,
  type QueueItem,
} from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import {
  A_MD,
  binding,
  C1,
  C2,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  type RigOptions,
  rev,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const C_MD = path("notes/c.md");
const ARCHIVE_A = path("archive/a.md");
const ARCHIVE_C = path("archive/c.md");
const OUTSIDE: RigOptions = { paths: new ScriptedPathPolicy({ outsideSyncedSet: ["archive"] }) };

type DeleteOp = Extract<Operation, { kind: "delete" }>;

function answer(rig: Rig, results: OperationResult[]): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(100)) });
}

function deletesSent(rig: Rig): DeleteOp[] {
  return rig.lastOps().filter((op): op is DeleteOp => op.kind === "delete");
}

/** Renames the folder `notes` to `to` as one vault event. */
function renameFolder(rig: Rig, to: string): void {
  rig.vault.userRenameFolder(path("notes"), path(to));
  rig.deliverEvents();
}

/** The device reads its selective-sync rules again, now excluding these folders. */
function exclude(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
}

/**
 * A ready device holding F1 at notes/a.md and F2 at `f2Path` whose folder move of `notes` to
 * `archive` is outstanding. The folder move was recorded while every target was in the synced set;
 * the device has since read rules excluding `excluded`, as the server applied them.
 */
function folderMoveRig(
  excluded: readonly string[] = ["archive"],
  f2Path = C_MD,
): { rig: Rig; op: QueueItem } {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: f2Path, base: rev("R7") })]).ready();
  renameFolder(rig, "archive");
  const [op] = rig.queue();
  assert.ok(op?.kind === "folder-move" && op.status === "sent");
  if (excluded.length > 0) exclude(rig, excluded);
  return { rig, op };
}

function refuseOutside(rig: Rig, op: QueueItem): void {
  answer(rig, [
    { operationId: op.operationId, outcome: "path-rejected", reason: OUTSIDE_SYNCED_SET_REASON },
  ]);
}

function commitAll(rig: Rig, ops: readonly Operation[], from: number): void {
  answer(
    rig,
    ops.map((op, i) => ({
      operationId: op.operationId,
      outcome: "committed" as const,
      revision: rev(`RC${i}`),
      position: pos(from + i),
      ...(op.kind === "delete" ? { file: op.file } : {}),
    })),
  );
}

test("SP-115, FR-045: a move out of the selective-sync set is sent as a delete with its base, marked moved out", () => {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: [path("archive")] } },
  }).ready();
  rig.vault.userRename(A_MD, ARCHIVE_A);
  rig.deliverEvents();
  const [item] = rig.queue();
  assert.equal(item?.kind, "delete");
  assert.equal(item?.movedOutOfSyncedSet, true);
  assert.deepEqual(deletesSent(rig), [
    {
      operationId: item?.operationId,
      envelope: null,
      kind: "delete",
      file: F1,
      base: rev("R1"),
      movedOutOfSyncedSet: true,
    },
  ]);
  assert.equal(rig.read(ARCHIVE_A), C1, "the local file stays where the user put it");
});

test("SP-115, FR-045: the file moved out stays where the user put it, recorded as excluded, after its delete is acknowledged", () => {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: [path("archive")] } },
  }).ready();
  rig.vault.userRename(A_MD, ARCHIVE_A);
  rig.deliverEvents();
  const excluded = [{ fileId: F1, path: ARCHIVE_A, kind: "excluded" }];
  assert.deepEqual(rig.snapshot().exclusions, excluded, "recorded with the delete");
  const [item] = rig.queue();
  assert.ok(item !== undefined);
  answer(rig, [
    {
      operationId: item.operationId,
      outcome: "committed",
      revision: rev("R2"),
      position: pos(101),
      file: F1,
    },
  ]);
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(F1)?.tombstone, true);
  assert.deepEqual(rig.snapshot().exclusions, excluded, "the acknowledgement keeps it");
  assert.equal(rig.read(ARCHIVE_A), C1);
});

/** F1 moved to archive/a.md while `archive` is excluded, its marked delete acknowledged. */
function movedOutAndDeleted(): Rig {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: [path("archive")] } },
  }).ready();
  rig.vault.userRename(A_MD, ARCHIVE_A);
  rig.deliverEvents();
  const [item] = rig.queue();
  assert.ok(item !== undefined);
  answer(rig, [
    {
      operationId: item.operationId,
      outcome: "committed",
      revision: rev("R2"),
      position: pos(101),
      file: F1,
    },
  ]);
  rig.answerPulls(pos(101));
  assert.equal(rig.snapshot().exclusions.length, 1);
  return rig;
}

function createsQueued(rig: Rig): string[] {
  return rig
    .queue()
    .filter((q) => q.kind === "create")
    .map((q) => (q.target.kind === "path" ? q.target.path : ""));
}

test("FR-045, data-model LocalExclusion: once the rules include the moved-out file again, it is recorded as a new file", () => {
  const rig = movedOutAndDeleted();
  rig.input({ kind: "connection-lost" });
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  rig.deliverEvents();
  assert.deepEqual(rig.snapshot().exclusions, [], "the exclusion goes when its condition does");
  assert.deepEqual(createsQueued(rig), [ARCHIVE_A], "the server deleted F1, so it is a new file");
  // Later saves are edits of that create, never lost.
  rig.vault.userSave(ARCHIVE_A, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "edit"],
  );
});

test("FR-045, data-model LocalExclusion: rules found changed at startup release the exclusion too", () => {
  const rig = movedOutAndDeleted();
  rig.crash();
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.boot();
  rig.input({ kind: "connection-lost" });
  rig.deliverEvents();
  assert.deepEqual(rig.snapshot().exclusions, []);
  assert.deepEqual(createsQueued(rig), [ARCHIVE_A]);
});

// Seeds 902 and 972: a new file the user saved inside a folder the device excluded has no binding
// and no exclusion record. When the rules include that folder again, the device must still take the
// file in: it rescans, and a scan records a local file it knows nothing about as a new file.
function savedUnderRule(excluded: readonly string[]): Rig {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: excluded.map((f) => path(f)) } },
  }).ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(ARCHIVE_C, text(C2));
  rig.deliverEvents();
  assert.deepEqual(createsQueued(rig), [], "a new file under the rule is not sent");
  return rig;
}

test("FR-045, INV-1: a new file saved under a rule is recorded once the rules include its folder again", () => {
  const rig = savedUnderRule(["archive"]);
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  rig.deliverEvents();
  assert.deepEqual(createsQueued(rig), [ARCHIVE_C]);
});

test("near miss: a rule change that still excludes the folder records nothing there", () => {
  const rig = savedUnderRule(["archive", "daily"]);
  rig.capabilities.setRules({ excludedFolders: [path("archive")] });
  rig.input({ kind: "selective-sync-changed" });
  rig.deliverEvents();
  assert.deepEqual(createsQueued(rig), []);
});

test("FR-045: a moved-out file renamed back into the synced set is recorded as a new file", () => {
  const rig = movedOutAndDeleted();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(ARCHIVE_A, A_MD);
  rig.deliverEvents();
  assert.deepEqual(rig.snapshot().exclusions, []);
  assert.deepEqual(createsQueued(rig), [A_MD]);
  assert.equal(rig.read(A_MD), C1);
});

test("FR-045: a moved-out file renamed within the excluded area stays excluded at its new path", () => {
  const rig = movedOutAndDeleted();
  rig.input({ kind: "connection-lost" });
  const ARCHIVE_B = path("archive/b.md");
  rig.vault.userRename(ARCHIVE_A, ARCHIVE_B);
  rig.deliverEvents();
  assert.deepEqual(rig.snapshot().exclusions, [{ fileId: F1, path: ARCHIVE_B, kind: "excluded" }]);
  assert.deepEqual(rig.queue(), []);
});

test("FR-045: a folder moved out of the synced set is a marked delete of every file in it", () => {
  const rig = Rig.synced(OUTSIDE, [binding({ fileId: F2, path: C_MD })]).ready();
  renameFolder(rig, "archive");
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((q) => [q.kind, q.target, q.movedOutOfSyncedSet]),
    [
      ["delete", { kind: "file", file: F1 }, true],
      ["delete", { kind: "file", file: F2 }, true],
    ],
  );
  assert.ok(!queue.some((q) => q.kind === "folder-move"), "no folder move is sent");
});

// Seeds 902 and 388: a file with a missing item has no local file in the folder, so it did not
// leave with it. The device sent a delete of it marked moved out, which the user never asked for.
test("FR-045, FR-119: a missing file does not leave the synced set with its folder", () => {
  const rig = Rig.synced(OUTSIDE, [binding({ fileId: F2, path: C_MD })]);
  rig.vault.userDelete(C_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.ready();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F2, path: C_MD, holdId: null }]);
  renameFolder(rig, "archive");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target, q.movedOutOfSyncedSet]),
    [["delete", { kind: "file", file: F1 }, true]],
    "only the file that was in the folder is deleted",
  );
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F2, path: C_MD, holdId: null }]);
  assert.equal(rig.bindingOf(F2)?.path, C_MD);
});

test("FR-044, FR-119: a missing file is no member of a folder move inside the synced set", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: C_MD })]);
  rig.vault.userDelete(C_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.ready();
  renameFolder(rig, "archive");
  const [move] = rig.queue();
  assert.equal(move?.kind, "folder-move");
  const members = move?.target.kind === "members" ? move.target.members : [];
  assert.deepEqual(
    members.map((m) => m.target),
    [{ kind: "file", file: F1 }],
  );
  assert.equal(rig.bindingOf(F2)?.path, C_MD, "the missing file's binding stays");
});

test("FR-045: a real delete event is not marked moved out", () => {
  const rig = Rig.synced(OUTSIDE).ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.equal(deletesSent(rig)[0]?.movedOutOfSyncedSet, false);
});

test("FR-045: a queued create moved out of the synced set becomes a marked delete of that create", () => {
  const rig = Rig.synced(OUTSIDE).ready();
  rig.input({ kind: "connection-lost" });
  const N_MD = path("notes/n.md");
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(N_MD, path("archive/n.md"));
  rig.deliverEvents();
  const [create, removal] = rig.queue();
  assert.equal(create?.kind, "create");
  assert.equal(removal?.kind, "delete");
  assert.deepEqual(removal?.target, { kind: "queued", operationId: create?.operationId });
  assert.equal(removal?.movedOutOfSyncedSet, true);
});

test("FR-033, FR-044: a folder move refused as outside the synced set, with every target outside, is resent as explicit deletes", () => {
  const { rig, op } = folderMoveRig();
  refuseOutside(rig, op);
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.blocked, [], "the exception to FR-044: nothing is blocked");
  const fileOf = (q: QueueItem): string => (q.target.kind === "file" ? q.target.file : "");
  assert.deepEqual(
    [...snapshot.queue]
      .sort((a, b) => fileOf(a).localeCompare(fileOf(b)))
      .map((q) => [q.kind, fileOf(q), q.base, q.movedOutOfSyncedSet, q.position, q.status]),
    [
      ["delete", F1, rev("R1"), true, op.position, "frozen"],
      ["delete", F2, rev("R7"), true, op.position, "frozen"],
    ],
    "each member's delete names the base the folder move named for it, in its queue place",
  );
  assert.ok(rig.notices.includes("moved-out-of-synced-set"), "the user is told");
  assert.equal(rig.read(ARCHIVE_A), C1, "the local files stay where the user put them");
  assert.equal(rig.read(ARCHIVE_C), C1);
  rig.answerPulls();
  const sent = deletesSent(rig);
  assert.deepEqual(
    sent.map((d) => [d.file, d.base, d.movedOutOfSyncedSet]).sort(),
    [
      [F1, rev("R1"), true],
      [F2, rev("R7"), true],
    ],
    "the deletes go out, so they pass through the delete guard",
  );
});

test("FR-033, FR-045: a resent delete held by the delete guard records a missing item", () => {
  const { rig, op } = folderMoveRig();
  refuseOutside(rig, op);
  rig.answerPulls();
  const sent = deletesSent(rig);
  answer(
    rig,
    sent.map((d, i) => ({
      operationId: d.operationId,
      outcome: "delete-held" as const,
      holdId: `H${i}` as never,
      file: d.file,
    })),
  );
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(
    rig
      .snapshot()
      .missing.map((m) => m.fileId)
      .sort(),
    [F1, F2],
  );
});

const exclusionsOf = (r: Rig) =>
  r
    .snapshot()
    .exclusions.map((e) => [e.fileId, e.path, e.kind])
    .sort();

test("FR-033, FR-045: members whose resent deletes are acknowledged are kept excluded, not offered again", () => {
  const { rig, op } = folderMoveRig();
  refuseOutside(rig, op);
  const excluded = [
    [F1, ARCHIVE_A, "excluded"],
    [F2, ARCHIVE_C, "excluded"],
  ];
  assert.deepEqual(exclusionsOf(rig), excluded, "recorded with the deletes, as a move out does");
  rig.answerPulls();
  commitAll(rig, deletesSent(rig), 101);
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(exclusionsOf(rig), excluded);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "the scan offers neither file again");
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.equal(rig.read(ARCHIVE_A), C1, "the local files stay where the user put them");
});

const SUB_C = path("notes/sub/c.md");
const ARCHIVE_SUB_C = path("archive/sub/c.md");

test("FR-033, FR-026: a refused folder move with some targets outside sends deletes for those and one folder move for the rest", () => {
  const { rig, op } = folderMoveRig(["archive/sub"], SUB_C);
  refuseOutside(rig, op);
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.blocked, []);
  const parts = snapshot.queue.map((q) => [
    q.kind,
    q.target,
    q.base,
    q.movedOutOfSyncedSet,
    q.position,
    q.status,
  ]);
  assert.deepEqual(
    parts.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [
      ["delete", { kind: "file", file: F2 }, rev("R7"), true, op.position, "frozen"],
      [
        "folder-move",
        {
          kind: "members",
          members: [
            {
              target: { kind: "file", file: F1 },
              base: rev("R1"),
              toPath: ARCHIVE_A,
              derivedFromPath: A_MD,
            },
          ],
        },
        null,
        false,
        op.position,
        "frozen",
      ],
    ],
    "the outside member is a delete and the inside one a folder move, in the folder move's place",
  );
  assert.ok(
    !snapshot.queue.some((q) => q.operationId === op.operationId),
    "the refused folder move is replaced by its parts in the same commit",
  );
  assert.deepEqual(exclusionsOf(rig), [[F2, ARCHIVE_SUB_C, "excluded"]]);
  assert.ok(rig.notices.includes("moved-out-of-synced-set"));
  rig.answerPulls();
  const sent = rig.lastOps();
  assert.deepEqual(sent.map((o) => o.kind).sort(), ["delete", "folder-move"]);
  // Both are acknowledged: F1 keeps its file ID at its new path, and nothing is offered again.
  commitAll(rig, sent, 101);
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(F1)?.path, ARCHIVE_A);
  assert.equal(rig.bindingOf(F1)?.tombstone ?? false, false, "F1 keeps its file ID");
  assert.equal(rig.bindingOf(F2)?.tombstone, true);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "no create for either member, and no reject loop");
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.equal(rig.read(ARCHIVE_A), C1);
  assert.equal(rig.read(ARCHIVE_SUB_C), C1);
});

test("FR-033, FR-044: a folder move refused as outside when this device finds every target inside is blocked, and nothing is deleted", () => {
  const { rig, op } = folderMoveRig([]);
  refuseOutside(rig, op);
  const snapshot = rig.snapshot();
  assert.deepEqual(
    snapshot.queue.map((q) => [q.kind, q.status]),
    [["folder-move", "blocked"]],
  );
  assert.deepEqual(snapshot.blocked.map((b) => b.path).sort(), [ARCHIVE_A, ARCHIVE_C]);
  assert.ok(rig.notices.includes("blocked-item"));
  assert.ok(!rig.notices.includes("moved-out-of-synced-set"));
  assert.deepEqual(snapshot.exclusions, []);
});

test("FR-033, FR-044: a resent folder move refused again as outside is blocked, not resent in a loop", () => {
  const { rig, op } = folderMoveRig(["archive/sub"], SUB_C);
  refuseOutside(rig, op);
  rig.answerPulls();
  const sent = rig.lastOps();
  const resent = sent.find((o) => o.kind === "folder-move");
  const removal = sent.find((o) => o.kind === "delete");
  assert.ok(resent !== undefined && removal !== undefined);
  answer(rig, [
    {
      operationId: resent.operationId,
      outcome: "path-rejected",
      reason: OUTSIDE_SYNCED_SET_REASON,
    },
    {
      operationId: removal.operationId,
      outcome: "committed",
      revision: rev("RD"),
      position: pos(101),
      file: F2,
    },
  ]);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.status]),
    [["folder-move", "blocked"]],
  );
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.path, b.fileId]),
    [[ARCHIVE_A, F1]],
  );
  assert.ok(rig.notices.includes("blocked-item"));
});

test("FR-026, FR-033: an edit recorded after the refused folder move still follows its delete", () => {
  const { rig, op } = folderMoveRig([]);
  rig.vault.userSave(ARCHIVE_A, text(C2));
  rig.deliverEvents();
  exclude(rig, ["archive"]);
  refuseOutside(rig, op);
  const onF1 = rig
    .queue()
    .filter((q) => q.target.kind === "file" && q.target.file === F1)
    .map((q) => q.kind);
  assert.deepEqual(onF1, ["delete", "edit"]);
  assert.equal(rig.queue().find((q) => q.kind === "edit")?.contentHash, hashOf(C2));
});

test("FR-044: a folder move refused for any other reason stays blocked and is not resent", () => {
  const { rig, op } = folderMoveRig();
  answer(rig, [{ operationId: op.operationId, outcome: "path-rejected", reason: "invalid-path" }]);
  const snapshot = rig.snapshot();
  assert.deepEqual(
    snapshot.queue.map((q) => [q.kind, q.status]),
    [["folder-move", "blocked"]],
  );
  assert.ok(rig.notices.includes("blocked-item"));
  assert.ok(!rig.notices.includes("moved-out-of-synced-set"));
});
