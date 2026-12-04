import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type FileId,
  type Operation,
  type OperationId,
  type OperationResult,
  type RevisionId,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { Revision } from "#src/ports/index.js";
import { type Device, Harness, type HarnessOptions } from "./support/harness.js";
import { landEdit } from "./support/journal.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);

function mergeOp(
  id: OperationId,
  file: FileId,
  base: RevisionId,
  device: string,
  merged: string,
): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "merge",
    file,
    base: { revision: base, epoch: E1 },
    deviceVersion: { hash: sha256ContentHash(text(device)), size: device.length },
    merged: { hash: sha256ContentHash(text(merged)), size: merged.length },
  };
}

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

function journal(h: Harness) {
  return h.store.readPage({ vault: VAULT, after: toSeq(0n), memberOffset: null, pageSize: null })
    .entries;
}

function revisions(h: Harness, ids: readonly RevisionId[]): readonly Revision[] {
  return h.store.readOpFacts({
    vault: VAULT,
    operationId: opId(250),
    file: null,
    revisions: ids,
    paths: [],
    canonicalKeys: [],
    hashes: [],
  }).revisions;
}

interface Race {
  readonly h: Harness;
  readonly a: Device;
  readonly b: Device;
  readonly file: FileId;
  readonly first: RevisionId;
  /** B's edit, which A's merge is based on. */
  readonly current: RevisionId;
}

/** A creates `a.md`, and B's edit makes it current, so A must merge onto B's revision. */
function race(options: HarnessOptions = {}, at = "a.md"): Race {
  const h = new Harness(options).start();
  const a = h.device();
  const b = h.device("device-b");
  const created = only(a.push([createOp(opId(1), at, h.hold(text("one")), 3)]).results);
  const file = created.file as FileId;
  const first = created.revision?.revision as RevisionId;
  const edited = only(b.push([editOp(opId(2), file, first, h.hold(text("bee")), 3)]).results);
  assert.equal(edited.outcome, "committed");
  return { h, a, b, file, first, current: edited.revision?.revision as RevisionId };
}

test("FR-029: a merge commits the device version and the merged content at one sequence", () => {
  const { h, a, file, current } = race();
  h.hold(text("ay"));
  h.hold(text("ay+bee"));
  const before = journal(h).length;
  const result = only(a.push([mergeOp(opId(10), file, current, "ay", "ay+bee")]).results);
  assert.equal(result.outcome, "merged");
  assert.equal(result.file, file);
  assert.equal(result.currentPath, "a.md");
  assert.equal(result.contentHash, sha256ContentHash(text("ay+bee")));
  assert.ok(result.position !== undefined, "a merged outcome has a position");
  const mergedId = result.revision?.revision as RevisionId;
  const deviceId = result.deviceVersionRevision?.revision as RevisionId;
  assert.ok(mergedId !== undefined && deviceId !== undefined && mergedId !== deviceId);

  const entries = journal(h);
  assert.equal(entries.length, before + 1, "one journal entry");
  const entry = entries.at(-1);
  assert.equal(entry?.kind, "merge");
  assert.equal(entry?.autoMerged, true, "the entry is marked auto-merged");
  assert.equal(entry?.seq, result.position?.seq);
  assert.deepEqual(
    entry?.revisions.map((r) => [r.revisionId, r.role, r.contentHash]),
    [
      [deviceId, "device-version", sha256ContentHash(text("ay"))],
      [mergedId, "merged", sha256ContentHash(text("ay+bee"))],
    ],
  );

  const [device, merged] = revisions(h, [deviceId, mergedId]);
  assert.ok(device !== undefined && merged !== undefined);
  assert.equal(merged.fileOrdinal, device.fileOrdinal + 1, "consecutive ordinals");
  assert.ok(device.parents.includes(current), "the device version names the server's current");
  assert.deepEqual(merged.parents, [deviceId, current], "the merge has both versions as parents");

  const known = h.store.readOpFacts({
    vault: VAULT,
    operationId: opId(250),
    file,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  }).file;
  assert.equal(known?.latestRevision, mergedId, "the merged revision is current");
  assert.equal(known?.latestContentRevision, mergedId);
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("ay+bee"));
});

test("FR-022: a retried merge returns the original result and adds nothing", () => {
  const { h, a, file, current } = race();
  h.hold(text("ay"));
  h.hold(text("ay+bee"));
  const op = mergeOp(opId(11), file, current, "ay", "ay+bee");
  const first = only(a.push([op]).results);
  const counters = h.store.mutationCounters();
  assert.deepEqual(only(a.push([op]).results), first);
  assert.equal(h.store.mutationCounters().revisions, counters.revisions);
  assert.equal(h.store.mutationCounters().journal, counters.journal);
});

test("Table M row 1: an unknown file is base-unknown and asks nothing of the merge policy", () => {
  const { h, a, current } = race();
  const mark = h.effects.length;
  const unknown = "AAAAAAAAAAAAAAAAAAAAAA" as FileId;
  const result = only(a.push([mergeOp(opId(12), unknown, current, "x", "y")]).results);
  assert.deepEqual(result, { operationId: opId(12), outcome: "base-unknown" });
  assert.equal(h.effects.slice(mark).filter((e) => e.kind === "validate-merge").length, 0);
});

test("Table M row 2: a content change after B is stale naming F's current revision, and nothing is asked", () => {
  const { h, a, file, first, current } = race();
  const mark = h.effects.length;
  const before = h.store.mutationCounters();
  const result = only(a.push([mergeOp(opId(13), file, first, "ay", "ay+one")]).results);
  assert.equal(result.outcome, "stale");
  assert.equal(result.revision?.revision, current);
  assert.equal(result.file, file);
  assert.equal(h.store.mutationCounters().revisions, before.revisions, "no revision");
  assert.equal(h.effects.slice(mark).filter((e) => e.kind === "validate-merge").length, 0);
});

test("Table M row 2: a delete after B is stale naming the delete revision", () => {
  const { a, b, file, current } = race();
  const gone = only(
    b.push([
      {
        operationId: opId(14),
        envelope: null,
        kind: "delete",
        file,
        base: { revision: current, epoch: E1 },
        movedOutOfSyncedSet: false,
      },
    ]).results,
  );
  assert.equal(gone.outcome, "committed");
  const result = only(a.push([mergeOp(opId(15), file, current, "ay", "ay+bee")]).results);
  assert.equal(result.outcome, "stale");
  assert.equal(result.revision?.revision, gone.revision?.revision);
});

test("Table M row 3: an opaque type is merge-rejected before the content-held check", () => {
  const { h, a, file, current } = race({ merge: { opaquePaths: ["a.md" as VaultPath] } });
  const mark = h.effects.length;
  // Neither version is held, so a content check before row 3 would answer content-missing.
  const result = only(a.push([mergeOp(opId(16), file, current, "ay", "ay+bee")]).results);
  assert.deepEqual(result, {
    operationId: opId(16),
    outcome: "merge-rejected",
    reason: "opaque-file-type",
  });
  const asked = h.effects.slice(mark).flatMap((e) => (e.kind === "validate-merge" ? [e] : []));
  assert.deepEqual(
    asked.map((e) => [e.check, e.path]),
    [["mergeability", "a.md"]],
    "only the mergeability of F's current path is asked",
  );
  assert.equal(h.effects.slice(mark).filter((e) => e.kind === "read-content").length, 0);
  assert.equal(journal(h).at(-1)?.kind, "edit", "no revision");
  assert.deepEqual(
    only(a.push([mergeOp(opId(16), file, current, "ay", "ay+bee")]).results),
    result,
  );
});

test("Table M: content the server lacks is content-missing, before validation, and records nothing", () => {
  const { h, a, file, current } = race();
  h.hold(text("ay"));
  const op = mergeOp(opId(17), file, current, "ay", "ay+bee");
  const before = h.store.mutationCounters();
  const mark = h.effects.length;
  const missing = only(a.push([op]).results);
  assert.deepEqual(missing, {
    operationId: opId(17),
    outcome: "content-missing",
    missingContent: [sha256ContentHash(text("ay+bee"))],
  });
  const kinds = h.effects.slice(mark).map((e) => (e.kind === "validate-merge" ? e.check : e.kind));
  assert.ok(kinds.includes("mergeability"), "row 3 is decided first");
  assert.ok(!kinds.includes("content") && !kinds.includes("read-content"), "no validation yet");
  assert.equal(h.store.mutationCounters().operations, before.operations, "no operation record");

  const both = only(a.push([mergeOp(opId(18), file, current, "dee", "dee+bee")]).results);
  assert.deepEqual(both.missingContent, [
    sha256ContentHash(text("dee")),
    sha256ContentHash(text("dee+bee")),
  ]);

  h.hold(text("ay+bee"));
  assert.equal(only(a.push([op]).results).outcome, "merged", "the same ID merges once held");
});

test("Table M row 4: the validator sees the merged bytes, and a rejection is merge-rejected with no revision", () => {
  const { h, a, file, current } = race({
    merge: {
      validations: [
        {
          path: "a.md" as VaultPath,
          content: text("ay+bee"),
          result: { kind: "rejected", reason: "unbalanced-fence" },
        },
      ],
    },
  });
  h.hold(text("ay"));
  h.hold(text("ay+bee"));
  const mark = h.effects.length;
  const before = h.store.mutationCounters();
  const result = only(a.push([mergeOp(opId(19), file, current, "ay", "ay+bee")]).results);
  assert.deepEqual(result, {
    operationId: opId(19),
    outcome: "merge-rejected",
    reason: "unbalanced-fence",
  });
  const validated = h.effects
    .slice(mark)
    .flatMap((e) => (e.kind === "validate-merge" && e.check === "content" ? [e] : []));
  assert.equal(validated.length, 1);
  assert.deepEqual(validated[0]?.content, text("ay+bee"));
  assert.equal(validated[0]?.path, "a.md");
  assert.equal(h.store.mutationCounters().revisions, before.revisions, "no revision");
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("bee"));
});

test("Table M: rows 1 to 3, the content check, the read of M, row 4, then one commit", () => {
  const { h, a, file, current } = race();
  h.hold(text("ay"));
  h.hold(text("ay+bee"));
  const mark = h.effects.length;
  a.push([mergeOp(opId(20), file, current, "ay", "ay+bee")]);
  const kinds = h.effects
    .slice(mark)
    .map((e) => (e.kind === "validate-merge" ? `validate-merge:${e.check}` : e.kind))
    .filter((kind) => kind !== "send");
  assert.deepEqual(kinds, [
    "authenticate",
    "read-request-facts",
    "commit",
    "read-op-facts",
    "read-op-facts",
    "validate-merge:mergeability",
    "read-content",
    "validate-merge:content",
    "commit",
    "record-evidence",
    "apply-plain-file",
  ]);
});

test("FR-124: a merge raced by another edit is decided again and becomes stale", () => {
  const { h, a, file, current } = race();
  h.hold(text("ay"));
  h.hold(text("ay+bee"));
  h.beforeCommit = (t) => {
    // The acceptance commit passes; the merge's commit finds another edit landed first.
    if (t.operation === undefined) h.beforeCommit = () => landEdit(h, file, text("cee"));
  };
  const result = only(a.push([mergeOp(opId(22), file, current, "ay", "ay+bee")]).results);
  assert.equal(result.outcome, "stale");
  assert.notEqual(result.revision?.revision, current);
  assert.equal(journal(h).at(-1)?.kind, "edit", "no merge entry");
});

test("FR-029: a moved file merges at its current path", () => {
  const { h, a, b, file, current } = race();
  const moved = only(
    b.push([
      {
        operationId: opId(23),
        envelope: null,
        kind: "move",
        file,
        base: { revision: current, epoch: E1 },
        toPath: "dir/b.md" as VaultPath,
      },
    ]).results,
  );
  assert.equal(moved.outcome, "committed");
  h.hold(text("ay"));
  h.hold(text("ay+bee"));
  const result = only(a.push([mergeOp(opId(24), file, current, "ay", "ay+bee")]).results);
  assert.equal(result.outcome, "merged", "a path change after B does not make it stale");
  assert.equal(result.currentPath, "dir/b.md");
  assert.deepEqual(h.store.userRead(VAULT, "dir/b.md" as VaultPath), text("ay+bee"));
  const hashes: ContentHash[] = journal(h)
    .at(-1)
    ?.revisions.map((r) => r.contentHash) as ContentHash[];
  assert.equal(hashes.length, 2);
});

test("REVIEW P5: a merge based on F's delete never revives F onto another live file's path", () => {
  const { h, a, b, file, current } = race();
  const gone = only(
    b.push([
      {
        operationId: opId(40),
        envelope: null,
        kind: "delete",
        file,
        base: { revision: current, epoch: E1 },
        movedOutOfSyncedSet: false,
      },
    ]).results,
  );
  assert.equal(gone.outcome, "committed");
  const other = only(b.push([createOp(opId(41), "a.md", h.hold(text("zed")), 3)]).results);
  assert.equal(other.outcome, "committed");
  assert.notEqual(other.file, file);
  h.hold(text("ay"));
  h.hold(text("ay+bee"));
  const deleteRev = gone.revision?.revision as RevisionId;
  const result = only(a.push([mergeOp(opId(42), file, deleteRev, "ay", "ay+bee")]).results);
  // Table M row 2: the stale names the delete, so the device pushes an edit that Table E decides.
  assert.equal(result.outcome, "stale");
  assert.equal(result.revision?.revision, deleteRev);
  const facts = h.store.readOpFacts({
    vault: VAULT,
    operationId: opId(251),
    file: null,
    revisions: [],
    paths: ["a.md" as VaultPath],
    canonicalKeys: [],
    hashes: [],
  });
  const liveAtPath = facts.liveFiles.filter((f) => f.path === "a.md");
  assert.deepEqual(
    h.store.userRead(VAULT, "a.md" as VaultPath),
    text("zed"),
    "the other live file's bytes on the server disk are kept",
  );
  assert.equal(
    liveAtPath.length,
    1,
    `outcome ${result.outcome} at ${result.currentPath}: ${liveAtPath.length} live files at a.md`,
  );
});
