/**
 * Owner decision I (2026-11-22): when the rules include a folder again, the device fetches the
 * files it skipped there that the server still has (FR-045, FR-049, FR-051, data-model
 * `LocalExclusion`). Seed 338 (high-sequence, 17 actions, INV-1 `unbound-live`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  binding,
  C1,
  C2,
  C3,
  C9,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const X1 = fileId("X1");
const COPY = fileId("XC");
const INBOX = path("inbox.md");
const NOTES_B = path("notes/b.md");
const DOCS_B = path("docs/b.md");
const ARCHIVE_B = path("archive/b.md");

/**
 * A device whose rules exclude `notes`, holding F2 at inbox.md. Another device created X1 at
 * notes/b.md holding C2 (R101): the device recorded only an exclusion for it and holds nothing.
 */
function skippedWhileExcluded(): Rig {
  const rig = new Rig({
    capabilities: { rules: { excludedFolders: [path("notes")] } },
  });
  rig.seed([binding({ fileId: F2, path: INBOX })]);
  rig.vault.seedFile(INBOX, text(C1));
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, kind: "create", file: X1, content: C2, path: NOTES_B }),
    ]),
  });
  rig.answerPulls(pos(101));
  assert.deepEqual(rig.snapshot().exclusions, [
    {
      fileId: X1,
      path: NOTES_B,
      kind: "excluded",
      pulled: { base: rev("R101"), baseHash: hashOf(C2) },
    },
  ]);
  assert.equal(rig.bindingOf(X1), undefined, "nothing of X1 is held");
  assert.equal(rig.read(NOTES_B), null);
  return rig;
}

/** The server holds X1's current revision at `at` with `content`, or deleted. */
function serverHas(rig: Rig, at: string, content: string, state: "live" | "deleted" = "live") {
  rig.respondTransfer = serveContents(new Map([["R101", C2]]), {
    revision: rev("R102"),
    path: path(at),
    content,
    state,
  });
}

/** The device reads rules that exclude `folders`. */
function rulesNow(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.deliverEvents();
  rig.answerPulls(pos(101));
}

function currentDownloads(rig: Rig): number {
  return rig.transfers.filter((t) => t.kind === "download" && "current" in t.source).length;
}

function sent(rig: Rig, kind: QueueItem["kind"]): QueueItem {
  const item = rig.queue().find((q) => q.kind === kind);
  assert.ok(item !== undefined && item.status === "sent", `a sent ${kind}`);
  return item;
}

test("decision I, FR-049: a file skipped under the rule that the server still has is downloaded once the rule ends", () => {
  const rig = skippedWhileExcluded();
  serverHas(rig, "notes/b.md", C3);
  rulesNow(rig, []);
  assert.equal(currentDownloads(rig), 1, "the current revision is fetched by file ID (FR-051)");
  assert.equal(rig.read(NOTES_B), C3);
  const x = rig.bindingOf(X1);
  assert.equal(x?.path, NOTES_B);
  assert.equal(x?.baseHash, hashOf(C3));
  assert.deepEqual(x?.base, rev("R102"));
  assert.equal(x?.needsCurrent, false);
  assert.deepEqual(rig.snapshot().exclusions, []);
  assert.deepEqual(rig.queue(), [], "nothing is sent for a file the server gave");
});

test("near miss: a rule change that still excludes the folder fetches nothing", () => {
  const rig = skippedWhileExcluded();
  serverHas(rig, "notes/b.md", C3);
  rulesNow(rig, ["notes", "daily"]);
  assert.equal(currentDownloads(rig), 0);
  assert.equal(rig.bindingOf(X1), undefined);
  assert.equal(rig.snapshot().exclusions.length, 1);
});

test("decision I: a file the server deleted while the rule stood ends its record with the pulled delete", () => {
  const rig = skippedWhileExcluded();
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      [
        entry({
          seq: 102,
          file: X1,
          path: NOTES_B,
          state: "deleted",
          content: C2,
        }),
      ],
      { start: pos(101) },
    ),
  });
  rig.answerPulls(pos(102));
  assert.deepEqual(rig.snapshot().exclusions, [], "the record of the deleted file ends");
  serverHas(rig, "notes/b.md", C2, "deleted");
  rulesNow(rig, []);
  assert.equal(currentDownloads(rig), 0, "nothing is fetched");
  assert.equal(rig.bindingOf(X1), undefined);
  assert.equal(rig.read(NOTES_B), null);
});

test("decision I: a file the server deleted after the last pull is dropped when the fetch says so", () => {
  const rig = skippedWhileExcluded();
  serverHas(rig, "notes/b.md", C2, "deleted");
  rulesNow(rig, []);
  assert.equal(currentDownloads(rig), 1);
  assert.equal(rig.read(NOTES_B), null, "nothing is written");
  const x = rig.bindingOf(X1);
  assert.ok(x === undefined || x.tombstone === true, "no live binding is left");
  assert.deepEqual(rig.snapshot().exclusions, []);
  assert.deepEqual(rig.queue(), [], "no delete is sent");
});

test("decision I, FR-041: a file the server moved since is downloaded at its current path", () => {
  const rig = skippedWhileExcluded();
  serverHas(rig, "docs/b.md", C2);
  rulesNow(rig, []);
  assert.equal(rig.read(DOCS_B), C2);
  assert.equal(rig.read(NOTES_B), null);
  assert.equal(rig.bindingOf(X1)?.path, DOCS_B);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("decision I: a file the server moved into a folder the rules still exclude is excluded there again", () => {
  const rig = skippedWhileExcluded();
  serverHas(rig, "archive/b.md", C2);
  rulesNow(rig, ["archive"]);
  assert.equal(rig.read(ARCHIVE_B), null, "nothing is written under the rule");
  assert.equal(rig.read(NOTES_B), null);
  assert.equal(rig.bindingOf(X1), undefined);
  assert.deepEqual(rig.snapshot().exclusions, [
    {
      fileId: X1,
      path: ARCHIVE_B,
      kind: "excluded",
      pulled: { base: rev("R102"), baseHash: hashOf(C2) },
    },
  ]);
});

test("decision I, Table C row 4: a file the user saved at the path meanwhile is kept as a copy and the server's file arrives", () => {
  const rig = skippedWhileExcluded();
  rig.vault.userSave(NOTES_B, text(C9));
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "a save under the rule is not recorded");
  serverHas(rig, "notes/b.md", C2);
  rulesNow(rig, []);
  assert.equal(rig.read(NOTES_B), C9, "the user's file is never overwritten");
  const create = sent(rig, "create");
  assert.equal(create.contentHash, hashOf(C9), "it is recorded as the user's own new file");
  assert.equal(rig.bindingOf(X1)?.needsCurrent, true, "X1 waits for the path");
  const copyPath = path("notes/b (conflict).md");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: create.operationId,
        outcome: "conflict-copy",
        copy: { file: COPY, path: copyPath, revision: rev("RC") },
        contentHash: hashOf(C9),
        position: pos(102),
        file: X1,
      },
    ]),
  });
  rig.answerPulls(pos(102));
  assert.equal(rig.read(copyPath), C9, "the user's content lives on as the copy");
  assert.equal(rig.bindingOf(COPY)?.path, copyPath);
  assert.equal(rig.read(NOTES_B), C2, "the server's file then takes its path");
  assert.equal(rig.bindingOf(X1)?.path, NOTES_B);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.deepEqual(rig.queue(), []);
});

test("decision I, decision H: a local file holding the server's content at the path is bound to that file again", () => {
  const rig = skippedWhileExcluded();
  // As after a pulled move took a held file into the excluded folder (decision H).
  rig.vault.seedFile(NOTES_B, text(C2));
  serverHas(rig, "notes/b.md", C2);
  rulesNow(rig, []);
  assert.equal(rig.read(NOTES_B), C2);
  const create = sent(rig, "create");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: create.operationId,
        outcome: "already-present",
        revision: rev("R101"),
        file: X1,
        contentHash: hashOf(C2),
        currentPath: NOTES_B,
      },
    ]),
  });
  rig.answerPulls(pos(102));
  const x = rig.bindingOf(X1);
  assert.equal(x?.path, NOTES_B, "the local file is X1 again");
  assert.equal(x?.baseHash, hashOf(C2));
  assert.equal(x?.needsCurrent, false);
  assert.equal(rig.read(NOTES_B), C2);
  assert.deepEqual(rig.queue(), []);
});

test("decision I: a crash after the release commit still fetches the file", () => {
  const rig = skippedWhileExcluded();
  serverHas(rig, "notes/b.md", C2);
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" }, (e) => e.kind === "transfer");
  assert.equal(rig.bindingOf(X1)?.needsCurrent, true, "the release is durable");
  assert.deepEqual(rig.snapshot().exclusions, []);
  rig.crash();
  serverHas(rig, "notes/b.md", C2);
  rig.boot();
  rig.answerPulls(pos(101));
  assert.equal(rig.read(NOTES_B), C2);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
});

test("decision I: a crash before the release commit releases on restart", () => {
  const rig = skippedWhileExcluded();
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.crash();
  serverHas(rig, "notes/b.md", C2);
  rig.boot();
  rig.answerPulls(pos(101));
  assert.equal(rig.read(NOTES_B), C2);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("decision I: a file rule 5 kept bound at an earlier revision takes the current one when the rule ends", () => {
  const rig = new Rig({
    capabilities: { rules: { excludedFolders: [path("notes")] } },
  });
  rig.seed([binding({ fileId: X1, path: NOTES_B })]);
  rig.vault.seedFile(NOTES_B, text(C1));
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, file: X1, content: C2, path: NOTES_B })]),
  });
  rig.answerPulls(pos(101));
  assert.equal(rig.read(NOTES_B), C1, "rule 5 keeps the local file");
  assert.equal(rig.snapshot().exclusions.length, 1);
  serverHas(rig, "notes/b.md", C2);
  rulesNow(rig, []);
  assert.equal(rig.read(NOTES_B), C2);
  assert.equal(rig.bindingOf(X1)?.baseHash, hashOf(C2));
  assert.deepEqual(rig.snapshot().exclusions, []);
  assert.deepEqual(rig.queue(), []);
});

test("decision I: a file the server deleted while the rule stood, with a local file saved there, leaves only the user's new file", () => {
  const rig = skippedWhileExcluded();
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      [
        entry({
          seq: 102,
          file: X1,
          path: NOTES_B,
          state: "deleted",
          content: C2,
        }),
      ],
      { start: pos(101) },
    ),
  });
  rig.answerPulls(pos(102));
  rig.vault.userSave(NOTES_B, text(C9));
  rig.deliverEvents();
  serverHas(rig, "notes/b.md", C2, "deleted");
  rulesNow(rig, []);
  assert.equal(currentDownloads(rig), 0);
  assert.equal(rig.bindingOf(X1), undefined, "no binding waits for the deleted file");
  assert.equal(rig.read(NOTES_B), C9);
  assert.equal(sent(rig, "create").contentHash, hashOf(C9), "the user's file is a new file");
});

test("decision I, section 5.6: a rule that ends during a cold-start reconcile fetches the file once the reconcile ends", () => {
  const rig = new Rig({
    capabilities: { rules: { excludedFolders: [path("skip")] } },
  });
  const server = new ReconcileServer();
  const SKIP_S = path("skip/s.md");
  server.files = [served("FS", "skip/s.md", C2), served("F1", "notes/a.md", C1)];
  server.pageSize = 1;
  rig.boot();
  server.drive(rig, () => rig.snapshot().exclusions.length > 0);
  assert.equal(rig.state.phase.kind, "cold-start");
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.read(SKIP_S), null, "the reconcile itself does not write it");
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R-FS"),
    path: SKIP_S,
    content: C2,
  });
  rig.answerPulls(server.snapshot);
  assert.equal(rig.read(SKIP_S), C2, "it is fetched once the device runs");
  assert.equal(rig.bindingOf(fileId("FS"))?.needsCurrent, false);
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("decisions H and I, rule 5 for a fetch: a held file whose current revision was excluded moves there, and takes it once the rule ends", () => {
  const rig = new Rig({ capabilities: { rules: { excludedFolders: [path("archive")] } } });
  rig.seed([binding({ fileId: X1, path: NOTES_B, needsCurrent: true })]);
  rig.vault.seedFile(NOTES_B, text(C1));
  serverHas(rig, "archive/b.md", C2);
  rig.ready();
  // Decision H: the local bytes move into the excluded folder; nothing downloaded is written.
  assert.equal(rig.read(ARCHIVE_B), C1, "the held bytes moved under the rule");
  assert.equal(rig.read(NOTES_B), null);
  assert.deepEqual(rig.snapshot().exclusions[0]?.pulled, {
    base: rev("R1"),
    baseHash: hashOf(C1),
  });
  rulesNow(rig, []);
  // The released local file is sent as a new file and never overwritten; the server keeps it as a
  // copy (its content C1 is not X1's current C2), and X1's current revision then takes the path.
  assert.equal(rig.read(ARCHIVE_B), C1, "the local file is never overwritten");
  const create = sent(rig, "create");
  assert.equal(create.contentHash, hashOf(C1));
  const copyPath = path("archive/b (conflict).md");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: create.operationId,
        outcome: "conflict-copy",
        copy: { file: COPY, path: copyPath, revision: rev("RC") },
        contentHash: hashOf(C1),
        position: pos(102),
        file: X1,
      },
    ]),
  });
  rig.answerPulls(pos(102));
  assert.equal(rig.read(copyPath), C1, "the local content lives on as the copy");
  assert.equal(rig.read(ARCHIVE_B), C2, "the file takes its server content at its server path");
  assert.equal(rig.read(NOTES_B), null);
  assert.equal(rig.bindingOf(X1)?.path, ARCHIVE_B);
  assert.deepEqual(rig.snapshot().exclusions, []);
  assert.deepEqual(rig.queue(), []);
});

test("decision I, FR-045: the user's rename of the excluded folder leaves the record of a server file in place", () => {
  const rig = skippedWhileExcluded();
  const NOTES_C = path("notes/c.md");
  const DOCS_C = path("docs/c.md");
  rig.vault.userSave(NOTES_C, text(C9));
  rig.deliverEvents();
  rig.vault.userRenameFolder(path("notes"), path("docs"));
  rig.deliverEvents();
  assert.deepEqual(
    rig.snapshot().exclusions.map((e) => [e.fileId, e.path]),
    [[X1, NOTES_B]],
    "X1 is still on the server at notes/b.md, which the rules exclude",
  );
  assert.equal(rig.read(DOCS_C), C9);
  const create = sent(rig, "create");
  assert.equal(create.contentHash, hashOf(C9), "the user's moved file is a new file");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: create.operationId,
        outcome: "committed",
        revision: rev("RN"),
        contentHash: hashOf(C9),
        position: pos(102),
        file: fileId("N1"),
        currentPath: DOCS_C,
      },
    ]),
  });
  rig.answerPulls(pos(102));
  serverHas(rig, "notes/b.md", C2);
  rulesNow(rig, []);
  assert.equal(rig.read(NOTES_B), C2, "the rule's end still brings X1");
  assert.equal(rig.read(DOCS_C), C9);
});
