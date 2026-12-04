import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type OperationResult,
  type RevisionId,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { deriveFindingId, diskBatchId, EMPTY_CONTENT_HASH } from "#src/disk-findings.js";
import { Harness } from "./support/harness.js";
import { effectsSince, fileOf, findings, hashOf, journal } from "./support/lane.js";
import { createOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const A = "a.md" as VaultPath;
const B = "b.md" as VaultPath;
const N = "new.md" as VaultPath;

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

function setup() {
  const h = new Harness().start();
  const a = h.device();
  const one = only(a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results);
  const two = only(a.push([createOp(opId(2), "b.md", h.hold(text("two")), 3)]).results);
  return {
    h,
    a,
    fileA: one.file as FileId,
    firstA: one.revision?.revision as RevisionId,
    fileB: two.file as FileId,
    firstB: two.revision?.revision as RevisionId,
  };
}

const editId = (bytes: Uint8Array) => deriveFindingId(VAULT, A, "genuine-edit", hashOf(bytes), 1);
const newId = (bytes: Uint8Array) => deriveFindingId(VAULT, N, "new-file", hashOf(bytes), 1);

test("section 4.3 step 5: the disk check runs for every vault after the gap, before requests", () => {
  const { h } = setup();
  const mark = h.effects.length;
  h.restart();
  const kinds = h.effects.slice(mark).map((e) => e.kind);
  const gap = kinds.lastIndexOf("commit", kinds.indexOf("disk-check"));
  assert.ok(gap >= 0 && gap < kinds.indexOf("disk-check"), "the gap commits first");
  assert.equal(effectsSince(h, mark, "disk-check").length, 1);
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-132: the findings that would create revisions are offered as one batch, named by their sorted IDs", () => {
  const { h, fileA, firstA } = setup();
  h.store.userWrite(VAULT, A, text("edited"));
  h.store.userWrite(VAULT, N, text("fresh"));
  const mark = h.effects.length;
  h.restart();
  const batches = effectsSince(h, mark, "consult-disk-guard").map((e) => e.batch);
  const ids = [editId(text("edited")), newId(text("fresh"))];
  assert.deepEqual(batches, [
    { vault: VAULT, batchId: diskBatchId([...ids].reverse()), edited: 1, created: 1 },
  ]);
  assert.equal(
    diskBatchId(ids),
    diskBatchId([...ids].reverse()),
    "the order of the IDs is irrelevant",
  );
  // The guard answered apply, so both entered the FR-038 pipeline before serving.
  const disk = journal(h).filter((e) => e.kind === "server-disk");
  assert.equal(disk.length, 2);
  const edit = disk.find((e) => e.revisions[0]?.file === fileA)?.revisions[0];
  assert.equal(edit?.origin, "server-disk");
  assert.ok(edit?.parents.includes(firstA), "on the last revision written to the path");
  assert.equal(fileOf(h, fileA)?.latestContentRevision, edit?.revisionId);
  assert.deepEqual(findings(h), []);
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-132: a held batch is retained and recorded held on its base, the owner alerted, and the vault keeps serving", () => {
  const { h, a, firstA } = setup();
  h.store.userWrite(VAULT, A, text("edited"));
  h.store.userWrite(VAULT, N, text("fresh"));
  const ids = [editId(text("edited")), newId(text("fresh"))];
  const batchId = diskBatchId(ids);
  h.guard.scriptBatch(batchId, { kind: "hold" });
  const entries = journal(h).length;
  const mark = h.effects.length;
  h.restart();
  assert.equal(journal(h).length, entries, "no revision");
  const stored = effectsSince(h, mark, "store-content").map((e) => e.command.hash);
  assert.deepEqual(new Set(stored), new Set([hashOf(text("edited")), hashOf(text("fresh"))]));
  const records = findings(h);
  assert.deepEqual(records.map((r) => [r.category, r.state, r.baseRevision]).sort(), [
    ["genuine-edit", "held", firstA],
    ["new-file", "held", null],
  ]);
  assert.deepEqual(new Set(records.map((r) => r.findingId)), new Set(ids));
  assert.deepEqual(h.alerts().at(-1), {
    kind: "disk-changes-held",
    vault: VAULT,
    batchId,
    edited: 1,
    created: 1,
  });
  assert.equal(h.state.phase.kind, "serving");
  assert.equal(a.pull().kind, "pull-page", "startup finished and the vault serves its journal");
  // A second start finds the same differences, which are already held, and records nothing new.
  h.restart();
  assert.equal(findings(h).length, 2);
});

test("FR-132: every other category is recorded flagged, with no revision and no delete", () => {
  const { h, fileA, fileB } = setup();
  h.store.userRemove(VAULT, A);
  h.store.userWrite(VAULT, B, new Uint8Array(0));
  const entries = journal(h).length;
  const mark = h.effects.length;
  h.restart();
  assert.equal(journal(h).length, entries);
  assert.equal(effectsSince(h, mark, "consult-disk-guard").length, 0, "nothing to offer");
  assert.equal(fileOf(h, fileA)?.state, "live", "a missing file is not deleted");
  const records = findings(h);
  assert.deepEqual(records.map((r) => [r.category, r.state, r.fileId]).sort(), [
    ["emptied", "flagged", fileB],
    ["missing", "flagged", fileA],
  ]);
  assert.equal(records.find((r) => r.category === "emptied")?.contentHash, EMPTY_CONTENT_HASH);
  assert.equal(records.find((r) => r.category === "missing")?.contentHash, null);
});
