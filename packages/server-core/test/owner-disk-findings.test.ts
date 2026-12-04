import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type FileId,
  type OperationResult,
  type RevisionId,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { CONTENT_UNAVAILABLE, deriveFindingId, diskBatchId } from "#src/disk-findings.js";
import type { ServerEffect } from "#src/effects.js";
import { Harness } from "./support/harness.js";
import {
  answersTo,
  commitsSince,
  done,
  facts,
  fileOf,
  findings,
  hashOf,
  journal,
  owner,
  revision,
} from "./support/lane.js";
import { createOp, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const A = "a.md" as VaultPath;
const N = "new.md" as VaultPath;

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

/** `a.md` holding "one", then a disk edit to "disk" and a new `new.md`, both held by the guard. */
function held() {
  const h = new Harness().start();
  const a = h.device();
  const created = only(a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results);
  h.store.userWrite(VAULT, A, text("disk"));
  h.store.userWrite(VAULT, N, text("fresh"));
  const edit = deriveFindingId(VAULT, A, "genuine-edit", hashOf(text("disk")), 1);
  const fresh = deriveFindingId(VAULT, N, "new-file", hashOf(text("fresh")), 1);
  h.guard.scriptBatch(diskBatchId([edit, fresh]), { kind: "hold" });
  h.restart();
  assert.deepEqual(
    findings(h).map((r) => r.state),
    ["held", "held"],
  );
  return {
    h,
    a,
    file: created.file as FileId,
    first: created.revision?.revision as RevisionId,
    edit,
    fresh,
  };
}

function recordOf(h: Harness, id: string) {
  return findings(h).find((r) => r.findingId === id);
}

test("FR-139: Use the disk version commits the recorded content on its base, and the record is applied in the same commit", () => {
  const { h, file, first, edit } = held();
  const mark = h.effects.length;
  const answer = done(owner(h, "use-disk-version", edit));
  assert.equal(answer.outcome, "committed");
  const commits = commitsSince(h, mark);
  assert.equal(commits.length, 1, "one commit");
  const [commit] = commits;
  assert.equal(commit?.entry?.kind, "server-disk");
  // An owner action has no operation kind, so it commits no record (owner decision 2026-11-22).
  assert.equal(commit?.operation, undefined);
  assert.deepEqual(
    commit?.findings?.map((r) => [r.findingId, r.state]),
    [[edit, "applied"]],
  );
  assert.deepEqual(commit?.preserveDisk, [{ path: A, hash: hashOf(text("disk")) }]);
  const rev = revision(h, fileOf(h, file)?.latestRevision as RevisionId);
  assert.equal(rev?.origin, "server-disk");
  assert.equal(rev?.contentHash, hashOf(text("disk")));
  assert.ok(rev?.parents.includes(first), "on the recorded baseRevision");
  assert.equal(recordOf(h, edit)?.state, "applied");
});

test("FR-139: the finding can be named by its path, and a new file becomes a new file", () => {
  const { h, fresh } = held();
  const answer = done(owner(h, "use-disk-version", N));
  assert.equal(answer.outcome, "committed");
  assert.equal(recordOf(h, fresh)?.state, "applied");
  const entry = journal(h).at(-1);
  assert.equal(entry?.revisions[0]?.path, N);
  assert.equal(entry?.revisions[0]?.origin, "server-disk");
});

test("FR-137, FR-139: divergence since the finding becomes a conflict copy, and the original keeps its edit", () => {
  const { h, a, file, first, edit } = held();
  only(a.push([editOp(opId(2), file, first, h.hold(text("device")), 6)]).results);
  const current = fileOf(h, file)?.latestRevision;
  const answer = done(owner(h, "use-disk-version", edit));
  assert.equal(answer.outcome, "conflict-copy");
  assert.equal(fileOf(h, file)?.latestRevision, current, "the original is unchanged");
  const copy = answer.result.copy;
  assert.equal(revision(h, copy?.revision as RevisionId)?.contentHash, hashOf(text("disk")));
  assert.equal(recordOf(h, edit)?.state, "applied");
  const pending = h.store.readPending(VAULT).filter((c) => c.toPath === A);
  for (const change of pending)
    assert.ok(change.preservedDiskHashes.includes(hashOf(text("disk"))));
});

test("FR-139: every held finding is used, one per lane input, each answered on its own", () => {
  const { h, edit, fresh } = held();
  const mark = h.effects.length;
  assert.deepEqual(owner(h, "use-disk-version-all", null), {
    kind: "done",
    outcome: null,
    result: {},
  });
  const commits = commitsSince(h, mark).filter((t) => t.entry !== undefined);
  assert.equal(commits.length, 2, "one commit per finding");
  assert.equal(recordOf(h, edit)?.state, "applied");
  assert.equal(recordOf(h, fresh)?.state, "applied");
  const queued = h.sent.filter((m) => m.to === "initiator" && m.correlation.includes("/"));
  assert.equal(queued.length, 2);
  for (const message of queued) {
    assert.ok(message.to === "initiator");
    assert.equal(answersTo(h, message.correlation)[0]?.kind, "done");
  }
});

test("FR-139: an unusable finding is refused with its reason, which the record keeps", () => {
  const h = new Harness().start();
  const a = h.device();
  only(a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results);
  h.store.userRemove(VAULT, A);
  h.restart();
  const [missing] = findings(h);
  assert.equal(missing?.category, "missing");
  const entries = journal(h).length;
  assert.deepEqual(owner(h, "use-disk-version", missing?.findingId as string), {
    kind: "refused",
    reason: "finding-unusable",
    detail: "file-missing",
  });
  assert.equal(journal(h).length, entries);
  assert.equal(findings(h)[0]?.unavailableReason, "file-missing");
  assert.equal(findings(h)[0]?.state, "flagged");
});

test("FR-139: content no longer available is refused and recorded as the reason", () => {
  const { h, edit } = held();
  const lost = hashOf(text("disk"));
  const perform = h.perform.bind(h);
  // The store reports the content gone, as a broken volume would.
  h.perform = (effect: ServerEffect) => {
    const value = perform(effect);
    if (effect.kind !== "read-op-facts" || !effect.query.hashes.includes(lost)) return value;
    const read = value as { facts: ReturnType<typeof facts> };
    return { ...read, facts: { ...read.facts, heldHashes: [] as ContentHash[], heldSizes: [] } };
  };
  const entries = journal(h).length;
  assert.deepEqual(owner(h, "use-disk-version", edit), {
    kind: "refused",
    reason: "content-unavailable",
    detail: CONTENT_UNAVAILABLE,
  });
  assert.equal(journal(h).length, entries);
  assert.equal(recordOf(h, edit)?.unavailableReason, CONTENT_UNAVAILABLE);
  assert.equal(recordOf(h, edit)?.state, "held", "the finding stays for the owner");
});

test("FR-139: a finding already used is refused and changes nothing", () => {
  const { h, edit } = held();
  done(owner(h, "use-disk-version", edit));
  const mark = h.effects.length;
  assert.deepEqual(owner(h, "use-disk-version", edit), {
    kind: "refused",
    reason: "finding-not-open",
    detail: "applied",
  });
  assert.deepEqual(commitsSince(h, mark), []);
  assert.deepEqual(owner(h, "use-disk-version", "no-such-finding"), {
    kind: "refused",
    reason: "unknown-target",
  });
  assert.ok(facts(h).vault !== null);
});
