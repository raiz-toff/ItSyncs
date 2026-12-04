import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type RevisionId,
  sha256ContentHash,
  toByteSize,
  utf8Encode,
} from "@obsidockd/protocol";

import type { CommitTransaction } from "#src/ports/index.js";
import { Harness } from "./support/harness.js";
import { landEdit } from "./support/journal.js";
import { createOp, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);

/** The files a commit changes, as the kernel's rule K12 counts them. */
function changedFiles(transaction: CommitTransaction): string[] {
  const changed = new Set<string>();
  for (const file of transaction.files ?? []) changed.add(file.fileId);
  for (const revision of transaction.revisions ?? []) changed.add(revision.fileId);
  for (const member of transaction.entry?.members ?? []) changed.add(member.fileId);
  for (const change of transaction.pendingPlain ?? []) changed.add(change.fileId);
  return [...changed];
}

test("FR-124: every commit carries expect: the head, and each changed file's latest revision", () => {
  const h = new Harness().start();
  const a = h.device();
  a.pull();
  const hash = h.hold(text("one"));
  const created = a.push([createOp(opId(1), "a.md", hash, 3)]).results[0];
  const edited = h.hold(text("two"));
  a.push([
    editOp(opId(2), created?.file as FileId, created?.revision?.revision as RevisionId, edited, 3),
  ]);
  const commits = h.effects.flatMap((e) => (e.kind === "commit" ? [e.transaction] : []));
  assert.ok(commits.length >= 4);
  for (const transaction of commits) {
    assert.equal(typeof transaction.expect.head, "bigint");
    const named = transaction.expect.files.map((f) => f.file);
    for (const file of changedFiles(transaction)) assert.ok(named.includes(file as FileId), file);
  }
  const create = commits.find((t) => t.entry?.kind === "create");
  assert.deepEqual(
    create?.expect.files.map((f) => f.latestRevision),
    ["absent"],
  );
  const edit = commits.find((t) => t.entry?.kind === "edit");
  assert.deepEqual(
    edit?.expect.files.map((f) => f.latestRevision),
    [created?.revision?.revision],
  );
});

test("FR-124: precondition-failed reads the facts again and decides again on what changed", () => {
  const h = new Harness().start();
  const a = h.device();
  const created = a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results[0];
  const file = created?.file as FileId;
  const base = created?.revision?.revision as RevisionId;
  // Just before A's edit commits, another writer's edit lands.
  h.beforeCommit = (t) => {
    if (t.operation === undefined) {
      h.beforeCommit = () => landEdit(h, file, text("theirs"));
    }
  };
  const result = a.push([editOp(opId(3), file, base, h.hold(text("a's")), 3)]).results[0];
  assert.equal(result?.outcome, "stale", "the second decision saw B's edit");
  const reads = h.effects.filter(
    (e) => e.kind === "read-op-facts" && e.query.operationId === opId(3),
  );
  assert.equal(reads.length, 4, "two reads per decision, and the operation was decided twice");
});

test("FR-124: three consecutive failures give retry-later, alert the owner and record nothing", () => {
  const h = new Harness().start();
  const a = h.device();
  const hash = h.hold(text("one"));
  let failures = 0;
  const failAgain = (): void => {
    if (failures++ >= 3) return;
    h.store.failNextCommitPrecondition((t) => t.operation !== undefined);
    h.beforeCommit = failAgain;
  };
  // The acceptance commit passes; the operation's three commits fail.
  h.beforeCommit = () => {
    h.beforeCommit = failAgain;
  };
  const before = h.store.mutationCounters();
  const result = a.push([createOp(opId(1), "a.md", hash, 3)]).results[0];
  assert.deepEqual(result, {
    operationId: opId(1),
    outcome: "retry-later",
    reason: "commit-recheck-exhausted",
  });
  assert.deepEqual(h.alerts(), [
    { kind: "commit-recheck-exhausted", vault: VAULT, operationId: opId(1) },
  ]);
  const after = h.store.mutationCounters();
  assert.equal(after.operations, before.operations);
  assert.equal(after.journal, before.journal);
  const retried = a.push([createOp(opId(1), "a.md", hash, 3)]).results[0];
  assert.equal(retried?.outcome, "committed", "the same ID commits on a later retry");
});

test("FR-027: content gone at commit is answered content-missing and records nothing", () => {
  const h = new Harness().start();
  const a = h.device();
  const bytes = text("fleeting");
  const hash = h.hold(bytes);
  h.beforeCommit = (t) => {
    // The acceptance commit passes; the operation's commit finds the content released.
    if (t.operation === undefined) {
      h.beforeCommit = () => {
        h.store.releaseContent(VAULT, hash);
      };
    }
  };
  const result = a.push([createOp(opId(1), "a.md", hash, bytes.length)]).results[0];
  assert.deepEqual(result, {
    operationId: opId(1),
    outcome: "content-missing",
    missingContent: [hash],
  });
  h.store.storeContent({
    vault: VAULT,
    hash,
    size: toByteSize(bytes.length),
    source: { kind: "bytes", bytes },
  });
  assert.equal(
    a.push([createOp(opId(1), "a.md", hash, bytes.length)]).results[0]?.outcome,
    "committed",
  );
  assert.equal(sha256ContentHash(bytes), hash);
});
