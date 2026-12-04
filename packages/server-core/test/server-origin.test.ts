import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  INT63_MAX,
  type OperationResult,
  type RevisionId,
  type Seq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { deriveFindingId, diskBatchId } from "#src/disk-findings.js";
import { Harness } from "./support/harness.js";
import {
  commitsSince,
  diskWatcher,
  done,
  effectsSince,
  facts,
  fileOf,
  findings,
  hashOf,
  journal,
  revision,
  webChange,
} from "./support/lane.js";
import { createOp, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const A = "a.md" as VaultPath;

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

/** One file, `a.md`, holding "one" on disk and in the journal. */
function setup() {
  const h = new Harness().start();
  const a = h.device();
  const created = only(a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results);
  return {
    h,
    a,
    file: created.file as FileId,
    first: created.revision?.revision as RevisionId,
  };
}

test("FR-038: a web edit enters Table E under a server-generated operation ID, on the base it names", () => {
  const { h, file, first } = setup();
  const mark = h.effects.length;
  const answer = done(webChange(h, { action: "edit", path: A, base: first, content: text("web") }));
  assert.equal(answer.outcome, "committed");
  assert.equal(answer.result.file, file);
  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "edit");
  const rev = entry?.revisions[0];
  assert.equal(rev?.origin, "web");
  assert.equal(rev?.contentHash, hashOf(text("web")));
  assert.ok(rev?.parents.includes(first), "the named base is a parent");
  assert.notEqual(entry?.operationId, opId(1));
  assert.equal(
    effectsSince(h, mark, "store-content").length,
    1,
    "the web's bytes are stored first",
  );
  assert.deepEqual(h.store.userRead(VAULT, A), text("web"), "and written to the plain file");
  assert.equal(effectsSince(h, mark, "record-evidence").length, 1);
});

test("FR-038: a web or API edit, move or delete naming no base is refused, and nothing commits", () => {
  const { h } = setup();
  for (const action of ["edit", "move", "delete"] as const) {
    const mark = h.effects.length;
    const answer = webChange(h, {
      action,
      path: A,
      base: null,
      content: text("x"),
      toPath: "b.md" as VaultPath,
      origin: "api",
    });
    assert.deepEqual(answer, { kind: "refused", reason: "base-required" }, action);
    assert.deepEqual(commitsSince(h, mark), [], action);
  }
});

test("FR-038: a web create commits a new file, and a create at a taken path follows Table C", () => {
  const { h } = setup();
  const created = done(
    webChange(h, { action: "create", path: "b.md" as VaultPath, base: null, content: text("bee") }),
  );
  assert.equal(created.outcome, "committed");
  assert.equal(journal(h).at(-1)?.kind, "create");
  assert.deepEqual(h.store.userRead(VAULT, "b.md" as VaultPath), text("bee"));
  const same = done(webChange(h, { action: "create", path: A, base: null, content: text("one") }));
  assert.equal(same.outcome, "already-present");
  const copy = done(
    webChange(h, { action: "create", path: A, base: null, content: text("other") }),
  );
  assert.equal(copy.outcome, "conflict-copy");
  assert.equal(journal(h).at(-1)?.kind, "conflict-copy");
  assert.equal(journal(h).at(-1)?.revisions[0]?.origin, "web");
});

test("FR-038: a stale web edit commits its content as a conflict copy in the same step", () => {
  const { h, a, file, first } = setup();
  only(a.push([editOp(opId(2), file, first, h.hold(text("device")), 6)]).results);
  const mark = h.effects.length;
  const answer = done(webChange(h, { action: "edit", path: A, base: first, content: text("web") }));
  assert.equal(answer.outcome, "conflict-copy");
  const commits = commitsSince(h, mark);
  assert.equal(commits.length, 1, "one step");
  assert.equal(commits[0]?.entry?.kind, "conflict-copy");
  const copy = answer.result.copy;
  assert.ok(copy !== undefined);
  assert.equal(fileOf(h, copy.file)?.conflictCopyOf?.fileId, file);
  assert.equal(revision(h, copy.revision)?.contentHash, hashOf(text("web")));
  assert.equal(fileOf(h, file)?.latestContentRevision === first, false, "the device's edit stays");
  assert.equal(commits[0]?.preserveDisk, undefined, "web content was never on the disk");
});

test("FR-038: a web move and a web delete enter Tables V and D, the delete asking the guard as the server", () => {
  const { h, file, first } = setup();
  const moved = done(
    webChange(h, { action: "move", path: A, base: first, toPath: "m.md" as VaultPath }),
  );
  assert.equal(moved.outcome, "committed");
  assert.equal(fileOf(h, file)?.path, "m.md");
  const mark = h.effects.length;
  const latest = fileOf(h, file)?.latestRevision as RevisionId;
  const gone = done(
    webChange(h, { action: "delete", path: "m.md" as VaultPath, base: latest, origin: "api" }),
  );
  assert.equal(gone.outcome, "committed");
  const asked = effectsSince(h, mark, "consult-guard");
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.request.device, "server");
  assert.equal(fileOf(h, file)?.state, "deleted");
  assert.equal(journal(h).at(-1)?.revisions[0]?.origin, "api");
});

test("FR-132: a disk-watcher edit asks the guard as a batch of one, then commits on the last revision written", () => {
  const { h, file, first } = setup();
  h.store.userWrite(VAULT, A, text("disk"));
  const mark = h.effects.length;
  diskWatcher(h, "a.md");
  const id = deriveFindingId(VAULT, A, "genuine-edit", hashOf(text("disk")), 1);
  const asked = effectsSince(h, mark, "consult-disk-guard");
  assert.deepEqual(
    asked.map((e) => e.batch),
    [{ vault: VAULT, batchId: diskBatchId([id]), edited: 1, created: 0 }],
  );
  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "server-disk");
  const rev = entry?.revisions[0];
  assert.equal(rev?.origin, "server-disk");
  assert.equal(rev?.file, file);
  assert.ok(rev?.parents.includes(first), "File.lastAppliedRevision is its base");
  const commit = commitsSince(h, mark).find((t) => t.entry !== undefined);
  assert.deepEqual(commit?.preserveDisk, [{ path: A, hash: hashOf(text("disk")) }]);
  assert.deepEqual(findings(h), [], "an applied disk change leaves no record");
});

test("FR-132: a disk-watcher change the guard holds is retained and recorded held, with no revision", () => {
  const { h, first } = setup();
  h.store.userWrite(VAULT, A, text("disk"));
  const id = deriveFindingId(VAULT, A, "genuine-edit", hashOf(text("disk")), 1);
  h.guard.scriptBatch(diskBatchId([id]), { kind: "hold" });
  const before = journal(h).length;
  diskWatcher(h, "a.md");
  assert.equal(journal(h).length, before, "no revision");
  const [record] = findings(h);
  assert.equal(record?.findingId, id);
  assert.equal(record?.state, "held");
  assert.equal(record?.baseRevision, first);
  assert.ok(h.store.contentHeld(VAULT, hashOf(text("disk"))), "the bytes are retained");
  assert.equal(h.alerts().at(-1)?.kind, "disk-changes-held");
  assert.deepEqual(h.store.userRead(VAULT, A), text("disk"), "the disk is left alone");
});

test("FR-038: a file disappearing from the server's disk creates no delete", () => {
  const { h, file } = setup();
  h.store.userRemove(VAULT, A);
  const before = journal(h).length;
  diskWatcher(h, "a.md");
  assert.equal(journal(h).length, before);
  assert.equal(fileOf(h, file)?.state, "live");
  assert.deepEqual(
    findings(h).map((r) => [r.category, r.state]),
    [["missing", "flagged"]],
  );
});

test("FR-137: a stale disk edit becomes a conflict copy whose hash the path's unapplied change preserves", () => {
  const { h, a, file, first } = setup();
  h.store.failPlainFile("io", { path: A });
  only(a.push([editOp(opId(2), file, first, h.hold(text("device")), 6)]).results);
  h.store.userWrite(VAULT, A, text("disk"));
  const mark = h.effects.length;
  diskWatcher(h, "a.md");
  const commit = commitsSince(h, mark).find((t) => t.entry !== undefined);
  assert.equal(commit?.entry?.kind, "conflict-copy");
  assert.equal(commit?.revisions?.[0]?.origin, "server-disk");
  const pending = h.store.readPending(VAULT).find((c) => c.toPath === A);
  assert.deepEqual(pending?.preservedDiskHashes, [hashOf(text("disk"))]);
  // The retry may now overwrite the disk, because the disk's bytes live on in the copy.
  h.step({ kind: "timer", purpose: "plain-file-retry" });
  h.pump();
  assert.deepEqual(h.store.userRead(VAULT, A), text("device"));
  const copy = facts(h, { copiesOf: file }).copies?.[0];
  assert.deepEqual(h.store.userRead(VAULT, copy?.path as VaultPath), text("disk"));
});

test("FR-137: an already-present decision naming an existing copy still preserves the disk's hash", () => {
  const { h, a, file, first } = setup();
  h.store.failPlainFile("io", { path: A, times: 10 });
  only(a.push([editOp(opId(2), file, first, h.hold(text("device")), 6)]).results);
  h.store.userWrite(VAULT, A, text("disk"));
  diskWatcher(h, "a.md");
  const entries = journal(h).length;
  const mark = h.effects.length;
  diskWatcher(h, "a.md");
  assert.equal(journal(h).length, entries, "no second copy");
  const commits = commitsSince(h, mark);
  assert.equal(commits.length, 1);
  assert.equal(commits[0]?.entry, undefined);
  assert.deepEqual(commits[0]?.preserveDisk, [{ path: A, hash: hashOf(text("disk")) }]);
});

/** Every sequence is used: assigning the next one would pass 2^63 - 1 (rule N6). */
function exhaustSequences(h: Harness): void {
  const vault = h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT);
  assert.ok(vault !== undefined);
  h.store.commit({
    vault: VAULT,
    expect: { head: vault.head, files: [] },
    vaultUpdate: { ...vault, nextSeq: INT63_MAX as Seq },
  });
}

test("N6: a web change that finds every sequence used assigns nothing and enters the hold", () => {
  const { h, first } = setup();
  const before = journal(h).length;
  exhaustSequences(h);
  const answer = webChange(h, { action: "edit", path: A, base: first, content: text("web") });
  assert.deepEqual(answer, { kind: "refused", reason: "sequence-exhausted" });
  assert.deepEqual(h.alerts(), [{ kind: "sequence-exhausted", vault: VAULT }]);
  assert.equal(
    h.store.loadBoot().meta.syncHold?.reason,
    "sequence-exhausted",
    "it survives a restart",
  );
  assert.equal(h.state.phase.kind, "held");
  assert.equal(journal(h).length, before, "no sequence was assigned");
  assert.deepEqual(h.store.userRead(VAULT, A), text("one"));
});
