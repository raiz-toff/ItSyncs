import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type OperationResult,
  type RevisionId,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { deriveFindingId, diskBatchId } from "#src/disk-findings.js";
import { Harness } from "./support/harness.js";
import { commitsSince, effectsSince, findings, hashOf, journal } from "./support/lane.js";
import { createOp, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const A = "a.md" as VaultPath;

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

/** `a.md` written as "one", then edited to "two", both applied to the disk. */
function setup() {
  const h = new Harness().start();
  const a = h.device();
  const one = only(a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results);
  const file = one.file as FileId;
  const first = one.revision?.revision as RevisionId;
  const two = only(a.push([editOp(opId(2), file, first, h.hold(text("two")), 3)]).results);
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  return { h, a, file, first, second: two.revision?.revision as RevisionId };
}

function holdEdit(h: Harness, bytes: Uint8Array, occurrence = 1): void {
  const id = deriveFindingId(VAULT, A, "genuine-edit", hashOf(bytes), occurrence);
  h.guard.scriptBatch(diskBatchId([id]), { kind: "hold" });
}

test("FR-139: an open record ends as resolved when the disk matches the journal again", () => {
  const { h } = setup();
  h.store.userWrite(VAULT, A, text("disk"));
  holdEdit(h, text("disk"));
  h.restart();
  assert.deepEqual(
    findings(h).map((r) => r.state),
    ["held"],
  );
  h.store.userWrite(VAULT, A, text("two"));
  h.restart();
  assert.deepEqual(
    findings(h).map((r) => r.state),
    ["resolved"],
  );
});

test("FR-139: a difference that returns after its record ended gets the next occurrence", () => {
  const { h } = setup();
  h.store.userWrite(VAULT, A, text("disk"));
  holdEdit(h, text("disk"));
  h.restart();
  h.store.userWrite(VAULT, A, text("two"));
  h.restart();
  h.store.userWrite(VAULT, A, text("disk"));
  holdEdit(h, text("disk"), 2);
  h.restart();
  const records = [...findings(h)].sort((x, y) => x.occurrence - y.occurrence);
  assert.deepEqual(
    records.map((r) => [r.occurrence, r.state]),
    [
      [1, "resolved"],
      [2, "held"],
    ],
  );
  assert.equal(
    records[1]?.findingId,
    deriveFindingId(VAULT, A, "genuine-edit", hashOf(text("disk")), 2),
  );
});

test("FR-140: a restored old copy is retained, recorded flagged, preserved, then put back", () => {
  const { h, file } = setup();
  h.store.userWrite(VAULT, A, text("one"));
  const entries = journal(h).length;
  const mark = h.effects.length;
  h.restart();
  assert.equal(journal(h).length, entries, "no revision");
  const after = h.effects.slice(mark).map((e) => e.kind);
  const check = after.indexOf("disk-check");
  const record = after.indexOf("commit", check);
  const putBack = after.indexOf("apply-plain-file", check);
  assert.ok(check < record && record < putBack, "the record is durable before the put-back");
  const [commit] = commitsSince(h, mark).filter((t) => t.findings !== undefined);
  assert.deepEqual(
    commit?.findings?.map((r) => [r.category, r.state, r.fileId, r.contentHash]),
    [["restored-old-copy", "flagged", file, hashOf(text("one"))]],
  );
  assert.deepEqual(commit?.preserveDisk, [{ path: A, hash: hashOf(text("one")) }]);
  const change = commit?.pendingPlain?.[0];
  assert.equal(
    change?.seq,
    h.store.loadBoot().vaults[0]?.head,
    "a put-back takes the head as its seq",
  );
  assert.equal(change?.contentHash, hashOf(text("two")), "it writes the journal's state");
  assert.deepEqual(change?.preservedDiskHashes, [hashOf(text("one"))]);
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"), "the journal's state is back on disk");
  assert.ok(h.store.contentHeld(VAULT, hashOf(text("one"))));
  // The record stays flagged until the owner acts, even though the disk matches again.
  h.restart();
  assert.deepEqual(
    findings(h).map((r) => r.state),
    ["flagged"],
  );
});

test("FR-140 K12: the commit that adds a put-back change expects that file's latest revision", () => {
  const { h, file, second } = setup();
  h.store.userWrite(VAULT, A, text("one"));
  const mark = h.effects.length;
  h.restart();
  const [commit] = commitsSince(h, mark).filter((t) => t.pendingPlain !== undefined);
  assert.deepEqual(
    commit?.pendingPlain?.map((change) => change.fileId),
    [file],
  );
  assert.deepEqual(commit?.expect.files, [{ file, latestRevision: second }]);
});

test("FR-140: a restored old copy equal to an open record adds no second record and is still put back", () => {
  const { h } = setup();
  h.store.userWrite(VAULT, A, text("one"));
  h.restart();
  h.store.userWrite(VAULT, A, text("one"));
  const mark = h.effects.length;
  h.restart();
  assert.equal(findings(h).length, 1);
  const [commit] = commitsSince(h, mark).filter((t) => t.pendingPlain !== undefined);
  assert.equal(commit?.findings, undefined, "no second record");
  const used = (commit?.pendingPlain ?? []).map((c) => c.ordinal);
  // Ordinal 0 is the edit at the head, and 1 the first put-back.
  assert.deepEqual(used, [2], "the next ordinal for the head and file");
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
});

test("FR-140: a change is added only when the path has none, and the path's own change carries the hash", () => {
  const { h, a, file, second } = setup();
  h.store.failPlainFile("io", { path: A, times: 1 });
  only(a.push([editOp(opId(3), file, second, h.hold(text("three")), 5)]).results);
  h.store.userWrite(VAULT, A, text("one"));
  const mark = h.effects.length;
  h.restart();
  const commit = commitsSince(h, mark).find((t) => t.findings !== undefined);
  assert.equal(commit?.pendingPlain, undefined, "the unapplied edit puts the file back");
  assert.deepEqual(commit?.preserveDisk, [{ path: A, hash: hashOf(text("one")) }]);
  assert.deepEqual(h.store.userRead(VAULT, A), text("three"));
});

test("FR-140: a crash between the record's commit and the put-back loses neither", () => {
  const { h } = setup();
  h.store.userWrite(VAULT, A, text("one"));
  h.before("apply-plain-file", () => {
    throw new Error("crash");
  });
  assert.throws(() => h.restart(), /crash/);
  assert.equal(findings(h).length, 1, "the record is durable");
  assert.ok(h.store.contentHeld(VAULT, hashOf(text("one"))), "so is the content");
  assert.deepEqual(h.store.userRead(VAULT, A), text("one"), "the file is not back yet");
  const pending = h.store.readPending(VAULT);
  assert.equal(pending.length, 1);
  const mark = h.effects.length;
  h.restart();
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"), "step 3 finishes the put-back");
  assert.deepEqual(h.store.readPending(VAULT), []);
  assert.equal(findings(h).length, 1);
  assert.deepEqual(
    findings(h).map((r) => r.state),
    ["flagged"],
  );
  assert.equal(effectsSince(h, mark, "consult-disk-guard").length, 0);
});
