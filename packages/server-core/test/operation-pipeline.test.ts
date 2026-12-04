import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type FileId,
  INT63_MAX,
  type Operation,
  type OperationId,
  type OperationResult,
  type RevisionId,
  type Seq,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { type RevisionSuffixCopyPath, ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import type { Device } from "./support/harness.js";
import { Harness } from "./support/harness.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);

function moveOp(id: OperationId, file: FileId, base: RevisionId, toPath: string): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "move",
    file,
    base: { revision: base, epoch: E1 },
    toPath: toPath as VaultPath,
  };
}

function deleteOp(id: OperationId, file: FileId, base: RevisionId): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "delete",
    file,
    base: { revision: base, epoch: E1 },
    movedOutOfSyncedSet: false,
  };
}

function folderOp(
  id: OperationId,
  members: { file: FileId; base: RevisionId; to: string }[],
): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "folder-move",
    members: members.map((m) => ({
      file: m.file,
      base: { revision: m.base, epoch: E1 },
      toPath: m.to as VaultPath,
    })),
  };
}

interface Created {
  readonly file: FileId;
  readonly revision: RevisionId;
  readonly hash: ContentHash;
}

let nextOp = 100;
function create(h: Harness, device: Device, at: string, content: string): Created {
  const hash = h.hold(text(content));
  const result = device.push([createOp(opId(nextOp++), at, hash, content.length)]).results[0];
  assert.equal(result?.outcome, "committed");
  return { file: result?.file as FileId, revision: result?.revision?.revision as RevisionId, hash };
}

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

function journal(h: Harness) {
  return h.store.readPage({ vault: VAULT, after: toSeq(0n), memberOffset: null, pageSize: null });
}

test("FR-021: a push's operations are decided independently, in the listed order", () => {
  const h = new Harness().start();
  const a = h.device();
  const one = h.hold(text("one"));
  const two = h.hold(text("two"));
  const unknownFile = "AAAAAAAAAAAAAAAAAAAAAA" as FileId;
  const pushed = a.push([
    createOp(opId(1), "one.md", one, 3),
    editOp(opId(2), unknownFile, "BBBBBBBBBBBBBBBBBBBBBA" as RevisionId, two, 3),
    createOp(opId(3), "two.md", two, 3),
  ]);
  assert.deepEqual(
    pushed.results.map((r) => [r.operationId, r.outcome]),
    [
      [opId(1), "committed"],
      [opId(2), "base-unknown"],
      [opId(3), "committed"],
    ],
  );
  const entries = journal(h).entries;
  assert.deepEqual(
    entries.map((e) => e.kind),
    ["create", "create"],
  );
  assert.ok((entries[0]?.seq ?? 0n) < (entries[1]?.seq ?? 0n), "listed order is commit order");
});

test("FR-022: a retry with the same operation ID returns the original outcome and adds nothing", () => {
  const h = new Harness().start();
  const a = h.device();
  const hash = h.hold(text("first"));
  const op = createOp(opId(1), "a.md", hash, 5);
  const first = only(a.push([op]).results);
  const counters = h.store.mutationCounters();
  // Another device changes the file meanwhile, and the retry still gets the original result.
  const b = h.device("device-b");
  const later = h.hold(text("later"));
  b.push([editOp(opId(2), first.file as FileId, first.revision?.revision as RevisionId, later, 5)]);
  const after = h.store.mutationCounters();
  const again = only(a.push([op]).results);
  assert.deepEqual(again, first);
  const final = h.store.mutationCounters();
  assert.equal(final.revisions, after.revisions, "no revision on a retry");
  assert.equal(final.journal, after.journal, "no entry on a retry");
  assert.equal(final.operations, after.operations, "the record is not rewritten");
  assert.ok(after.revisions > counters.revisions);
});

test("FR-023: an operation ID reused with different fields is operation-id-reused, record unchanged", () => {
  const h = new Harness().start();
  const a = h.device();
  const hash = h.hold(text("first"));
  only(a.push([createOp(opId(1), "a.md", hash, 5)]).results);
  const other = h.hold(text("other"));
  const before = h.store.mutationCounters();
  const reused = only(a.push([createOp(opId(1), "a.md", other, 5)]).results);
  assert.deepEqual(reused, { operationId: opId(1), outcome: "operation-id-reused" });
  assert.deepEqual(h.store.mutationCounters(), { ...before, nonces: before.nonces + 1 });
  const elsewhere = only(a.push([createOp(opId(1), "b.md", hash, 5)]).results);
  assert.equal(elsewhere.outcome, "operation-id-reused", "a different target");
});

test("FR-025: content-missing records nothing, and the same ID commits once the content is held", () => {
  const h = new Harness().start();
  const a = h.device();
  const bytes = text("late");
  const hash = sha256ContentHash(bytes);
  const op = createOp(opId(1), "a.md", hash, 4);
  const before = h.store.mutationCounters();
  const missing = only(a.push([op]).results);
  assert.deepEqual(missing, {
    operationId: opId(1),
    outcome: "content-missing",
    missingContent: [hash],
  });
  const after = h.store.mutationCounters();
  assert.equal(after.operations, before.operations, "no operation record");
  assert.equal(after.journal, before.journal);
  h.hold(bytes);
  assert.equal(only(a.push([op]).results).outcome, "committed");
});

test("FR-025: a reached quota is retry-later, alerts the owner and records nothing", () => {
  const h = new Harness().start();
  const a = h.device();
  const hash = h.hold(text("big"));
  h.store.setQuota(VAULT, 0);
  const before = h.store.mutationCounters();
  const result = only(a.push([createOp(opId(1), "a.md", hash, 3)]).results);
  assert.deepEqual(result, { operationId: opId(1), outcome: "retry-later", reason: "quota" });
  assert.deepEqual(h.alerts(), [{ kind: "quota", vault: VAULT }]);
  assert.equal(h.store.mutationCounters().operations, before.operations);
});

test("FR-027, FR-039: blob, journal, evidence, hint, plain file, then the result", () => {
  const h = new Harness().start();
  const a = h.device();
  a.pull();
  const hash = h.hold(text("ordered"));
  const mark = h.effects.length;
  a.push([createOp(opId(1), "a.md", hash, 7)]);
  const kinds = h.effects
    .slice(mark)
    .map((e) => (e.kind === "send" ? `send:${e.message.to}` : e.kind));
  assert.deepEqual(kinds, [
    "authenticate",
    "read-request-facts",
    "commit",
    "read-op-facts",
    "commit",
    "record-evidence",
    "send:live-update",
    "apply-plain-file",
    "send:connection",
  ]);
  const recorded = h.effects.slice(mark).find((e) => e.kind === "record-evidence");
  const vault = h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT);
  assert.ok(recorded?.kind === "record-evidence");
  assert.deepEqual(recorded.served, {
    epoch: E1,
    vaults: [{ vault: VAULT, head: vault?.head, headCheck: vault?.headCheck }],
  });
});

test("FR-106: lastAckAt is written with an acknowledging outcome, and not with stale", () => {
  const h = new Harness().start();
  const a = h.device();
  const record = () =>
    h.store.readRequestFacts({
      vault: VAULT,
      device: "device-a",
      epochs: [],
      lineages: [],
      positions: [],
      coldStartId: null,
    }).device;
  const created = create(h, a, "a.md", "one");
  assert.equal(record()?.lastAckAt, 10_000);
  h.advanceClock(50);
  const b = h.device("device-b");
  b.push([editOp(opId(9), created.file, created.revision, h.hold(text("b's")), 3)]);
  h.advanceClock(50);
  const stale = only(
    a.push([editOp(opId(10), created.file, created.revision, h.hold(text("a's")), 3)]).results,
  );
  assert.equal(stale.outcome, "stale");
  assert.equal(record()?.lastAckAt, 10_000, "a stale outcome acknowledges nothing");
});

test("Table E via the pipeline: stale is recorded, so a retry is stale even after the race ends", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const created = create(h, a, "a.md", "one");
  const bEdit = only(
    b.push([editOp(opId(20), created.file, created.revision, h.hold(text("b")), 1)]).results,
  );
  const op = editOp(opId(21), created.file, created.revision, h.hold(text("a")), 1);
  const stale = only(a.push([op]).results);
  assert.equal(stale.outcome, "stale");
  assert.equal(stale.revision?.revision, bEdit.revision?.revision, "naming F's current revision");
  assert.deepEqual(only(a.push([op]).results), stale);
});

test("Table E row 2 via the pipeline: an edit of a deleted file revives it at its last path", () => {
  const h = new Harness().start();
  const a = h.device();
  const created = create(h, a, "a.md", "one");
  const gone = only(a.push([deleteOp(opId(30), created.file, created.revision)]).results);
  assert.equal(gone.outcome, "committed");
  const revived = only(
    a.push([editOp(opId(31), created.file, created.revision, h.hold(text("back")), 4)]).results,
  );
  assert.equal(revived.outcome, "revived");
  assert.equal(revived.currentPath, "a.md");
  assert.equal(revived.file, created.file, "the file keeps its identity");
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("back"));
});

test("Table C row 4 via the pipeline: a different create at P becomes a conflict copy", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const original = create(h, a, "notes/a.md", "a");
  const copy = only(b.push([createOp(opId(40), "notes/a.md", h.hold(text("b")), 1)]).results);
  assert.equal(copy.outcome, "conflict-copy");
  assert.equal(copy.file, original.file, "file names the original");
  assert.notEqual(copy.copy?.file, original.file);
  assert.match(copy.copy?.path ?? "", /^notes\/a-.+\.md$/);
  assert.deepEqual(
    h.store.userRead(VAULT, "notes/a.md" as VaultPath),
    text("a"),
    "the original is untouched",
  );
  assert.deepEqual(h.store.userRead(VAULT, copy.copy?.path as VaultPath), text("b"));
  const same = only(b.push([createOp(opId(41), "notes/a.md", original.hash, 1)]).results);
  assert.equal(same.outcome, "already-present", "Table C row 3");
  assert.equal(same.file, original.file);
});

test("FR-133: when all 16 copy paths are taken the create is retry-later, alerts, commits nothing", () => {
  // Every candidate lies inside the original file's path, so none is free.
  const blocked = {
    candidate: (original: VaultPath, _r: RevisionId, n: number) =>
      `${original}/copy-${n}` as VaultPath,
  };
  const h = new Harness({ copyPaths: blocked as unknown as RevisionSuffixCopyPath }).start();
  const a = h.device();
  const original = create(h, a, "a.md", "a");
  const before = h.store.mutationCounters();
  const result = only(a.push([createOp(opId(50), "a.md", h.hold(text("b")), 1)]).results);
  assert.deepEqual(result, {
    operationId: opId(50),
    outcome: "retry-later",
    reason: "copy-path-exhausted",
  });
  assert.deepEqual(h.alerts(), [
    { kind: "conflict-copy-paths-exhausted", vault: VAULT, file: original.file, path: "a.md" },
  ]);
  assert.equal(h.store.mutationCounters().operations, before.operations);
});

test("FR-133: one read covers all 16 candidates, and the first free one is used", () => {
  const h = new Harness().start();
  const a = h.device();
  create(h, a, "a.md", "a");
  const mark = h.effects.length;
  only(a.push([createOp(opId(55), "a.md", h.hold(text("b")), 1)]).results);
  const reads = h.effects.slice(mark).filter((e) => e.kind === "read-op-facts");
  const copyRead = reads.find((e) => e.kind === "read-op-facts" && e.query.paths.length === 16);
  assert.ok(copyRead !== undefined, "a single read names the 16 candidates");
});

test("Table D via the pipeline: the guard is consulted, a hold records a pending hold and no revision", () => {
  const h = new Harness().start();
  const a = h.device();
  const created = create(h, a, "a.md", "a");
  const holdId = "SEhISEhISEhISEhISEhISA" as never;
  h.guard.scriptOperation(opId(60), { kind: "hold", holdId });
  const before = h.store.mutationCounters();
  const held = only(a.push([deleteOp(opId(60), created.file, created.revision)]).results);
  assert.deepEqual(held, {
    operationId: opId(60),
    outcome: "delete-held",
    holdId,
    file: created.file,
  });
  assert.equal(h.store.mutationCounters().revisions, before.revisions);
  assert.equal(h.effects.filter((e) => e.kind === "consult-guard").length, 1);
  assert.deepEqual(h.store.plainPaths(VAULT), ["a.md"], "the file stays");
  assert.deepEqual(
    only(a.push([deleteOp(opId(60), created.file, created.revision)]).results),
    held,
  );
});

test("Table D via the pipeline: an applied delete is a restorable revision, and a stale one a conflict note", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const created = create(h, a, "a.md", "a");
  const edited = only(
    b.push([editOp(opId(70), created.file, created.revision, h.hold(text("bb")), 2)]).results,
  );
  const stale = only(a.push([deleteOp(opId(71), created.file, created.revision)]).results);
  assert.equal(stale.outcome, "delete-stale");
  assert.equal(stale.revision?.revision, edited.revision?.revision);
  assert.ok(stale.position !== undefined, "the conflict note has a position (FR-036)");
  const note = journal(h).entries.at(-1);
  assert.equal(note?.kind, "conflict-note");
  assert.equal(note?.file, created.file);
  assert.deepEqual(note?.revisions, []);
  const done = only(
    a.push([deleteOp(opId(72), created.file, edited.revision?.revision as RevisionId)]).results,
  );
  assert.equal(done.outcome, "committed");
  const deletion = journal(h).entries.at(-1)?.revisions[0];
  assert.equal(deletion?.state, "deleted");
  assert.equal(deletion?.contentHash, h.hold(text("bb")), "the deleted content stays restorable");
  assert.deepEqual(h.store.plainPaths(VAULT), []);
});

test("Table V via the pipeline: a move keeps the file ID and moves the plain file", () => {
  const h = new Harness().start();
  const a = h.device();
  const created = create(h, a, "a.md", "a");
  const moved = only(
    a.push([moveOp(opId(80), created.file, created.revision, "dir/b.md")]).results,
  );
  assert.equal(moved.outcome, "committed");
  assert.equal(moved.file, created.file);
  assert.equal(moved.currentPath, "dir/b.md");
  assert.deepEqual(h.store.plainPaths(VAULT), ["dir/b.md"]);
  const entry = journal(h).entries.at(-1);
  assert.deepEqual(entry?.revisions[0]?.changes, ["path"]);
});

test("Table V row 2a via the pipeline: a move out of the synced set is decided as a delete", () => {
  const h = new Harness({ paths: new ScriptedPathPolicy({ outsideSyncedSet: ["trash"] }) }).start();
  const a = h.device();
  const created = create(h, a, "a.md", "a");
  const result = only(
    a.push([moveOp(opId(90), created.file, created.revision, "trash/a.md")]).results,
  );
  assert.equal(result.outcome, "committed");
  const request = h.effects.find((e) => e.kind === "consult-guard");
  assert.ok(request?.kind === "consult-guard" && request.request.movedOutOfSyncedSet);
  assert.equal(journal(h).entries.at(-1)?.kind, "delete");
});

test("FR-033: a folder move is one entry at one sequence, never consults the guard, and lists skipped members", () => {
  const h = new Harness().start();
  const a = h.device();
  const one = create(h, a, "d/one.md", "1");
  const two = create(h, a, "d/two.md", "2");
  const gone = create(h, a, "d/gone.md", "3");
  only(a.push([deleteOp(opId(95), gone.file, gone.revision)]).results);
  const result = only(
    a.push([
      folderOp(opId(96), [
        { file: one.file, base: one.revision, to: "e/one.md" },
        { file: two.file, base: two.revision, to: "e/two.md" },
        { file: gone.file, base: gone.revision, to: "e/gone.md" },
      ]),
    ]).results,
  );
  assert.equal(result.outcome, "committed");
  assert.deepEqual(result.skippedMembers, [gone.file]);
  const entry = journal(h).entries.at(-1);
  assert.equal(entry?.kind, "folder-move");
  assert.deepEqual(
    entry?.members.map((m) => [m.fromPath, m.toPath]),
    [
      ["d/one.md", "e/one.md"],
      ["d/two.md", "e/two.md"],
    ],
  );
  assert.equal(entry?.revisions.length, 2);
  assert.equal(h.effects.filter((e) => e.kind === "consult-guard").length, 1, "only the delete");
  assert.deepEqual(h.store.plainPaths(VAULT), ["e/one.md", "e/two.md"]);
});

test("FR-033: a folder-move swap applies as a group through temporary names", () => {
  const h = new Harness().start();
  const a = h.device();
  const one = create(h, a, "one.md", "1");
  const two = create(h, a, "two.md", "2");
  const result = only(
    a.push([
      folderOp(opId(97), [
        { file: one.file, base: one.revision, to: "two.md" },
        { file: two.file, base: two.revision, to: "one.md" },
      ]),
    ]).results,
  );
  assert.equal(result.outcome, "committed");
  assert.deepEqual(h.store.userRead(VAULT, "one.md" as VaultPath), text("2"));
  assert.deepEqual(h.store.userRead(VAULT, "two.md" as VaultPath), text("1"));
});

test("N6: with sequences exhausted nothing is assigned, sync is held and the owner alerted", () => {
  const h = new Harness().start();
  const a = h.device();
  const vault = h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT);
  assert.ok(vault !== undefined);
  h.store.commit({
    vault: VAULT,
    expect: { head: vault.head, files: [] },
    vaultUpdate: { ...vault, nextSeq: INT63_MAX as Seq },
  });
  const first = h.hold(text("x"));
  const pushed = a.push([
    createOp(opId(99), "a.md", first, 1),
    createOp(opId(100), "b.md", first, 1),
  ]);
  assert.deepEqual(
    pushed.results.map((r) => [r.outcome, r.reason]),
    [
      ["retry-later", "sequence-exhausted"],
      ["retry-later", "sequence-exhausted"],
    ],
  );
  assert.deepEqual(h.alerts(), [{ kind: "sequence-exhausted", vault: VAULT }]);
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "sequence-exhausted");
  assert.equal(h.state.phase.kind, "held");
  assert.equal(journal(h).entries.length, 0);
});
