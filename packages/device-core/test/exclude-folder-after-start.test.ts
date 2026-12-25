/**
 * Regression tests for Issue #2: excluding a folder after sync has started (after scan, during a
 * pull page, across pause & resume of a cold-start reconcile, or cancelling unsent queued uploads)
 * stops syncing files in the excluded folder without losing local files.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  A_MD,
  C1,
  C2,
  C9,
  entry,
  fileId,
  page,
  path,
  pos,
  Rig,
  serveContents,
  text,
} from "./harness.js";

test("excluding a folder right after startup scan completes does not queue scanned files in that folder", () => {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [] } } });
  rig.vault.seedFile(path("archive/one.md"), text(C1));
  rig.vault.seedFile(path("archive/two.md"), text(C2));
  rig.vault.seedFile(path("notes/keep.md"), text(C9));
  // Let the scan finish listing and hashing so `scanned: true` events are already in `state.events`.
  const readingFirst = rig.boot((effect) => effect.kind === "vault-read");
  assert.equal(readingFirst?.kind, "vault-read");
  rig.capabilities.setRules({ excludedFolders: [path("archive")] });
  rig.step({ kind: "selective-sync-changed" });
  rig.run();
  rig.answerPulls();
  rig.run();
  const createdPaths = rig
    .queue()
    .flatMap((item) =>
      item.kind === "create" && item.target.kind === "path" ? [item.target.path] : [],
    );
  assert.equal(createdPaths.includes(path("archive/two.md")), false);
  assert.equal(createdPaths.includes(path("notes/keep.md")), true);
});

test("excluding a folder stops downloading files in that folder on the next pull page while preserving rule-2 safety", () => {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [] } } }).ready();
  let downloads = 0;
  const baseServe = serveContents(
    new Map([
      ["R101", C1],
      ["R102", C2],
    ]),
  );
  rig.respondTransfer = (request) => {
    downloads += 1;
    return baseServe(request);
  };
  rig.capabilities.setRules({ excludedFolders: [path("archive")] });
  rig.step({ kind: "selective-sync-changed" });
  rig.run();
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  const entries = [
    entry({
      seq: 101,
      kind: "create",
      file: fileId("F10"),
      path: path("notes/first.md"),
      content: C1,
      revision: "R101",
    }),
    entry({
      seq: 102,
      kind: "create",
      file: fileId("F11"),
      path: path("archive/second.md"),
      content: C2,
      revision: "R102",
    }),
  ];
  const response = page(rig.counter(), entries, { start: pos(100), end: pos(102) });
  rig.input({ kind: "response", response });
  assert.equal(rig.read(path("notes/first.md")), C1);
  assert.equal(rig.read(path("archive/second.md")), null);
  assert.equal(downloads, 1, "archive/second.md was never downloaded");
  assert.equal(rig.snapshot().exclusions.find((e) => e.fileId === fileId("F11"))?.kind, "excluded");
});

test("resuming a paused cold-start after excluding a folder cancels unapplied download intent", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  rig.boot();
  server.drive(rig, () => rig.lastSent().kind === "manifest");
  rig.respondTransfer = (request) => server.transfer(request, rig);
  const open = rig.input(
    { kind: "response", response: server.respond(rig.lastSent()) },
    (effect) => effect.kind === "vault-apply",
  );
  assert.equal(open?.kind, "vault-apply");
  rig.crash();
  rig.capabilities.setRules({ excludedFolders: [path("notes")] });
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  rig.run();
  assert.equal(rig.read(A_MD), null, "started download was not written into newly excluded folder");
  assert.equal(rig.bindingOf(fileId("F1")), undefined);
  assert.equal(rig.snapshot().exclusions.find((e) => e.fileId === fileId("F1"))?.kind, "excluded");
});

test("drop-unsent user choice removes unsent queued operations in an excluded folder while keeping local files", () => {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [] } } }).ready();
  rig.vault.userSave(path("archive/queued.md"), text(C1));
  rig.vault.userSave(path("notes/keep.md"), text(C2));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  // Stop before sending push so both creates are durably in store.queue.
  rig.run((effect) => effect.kind === "send" && effect.request.kind === "push");
  // Simulate pause/crash, exclude "archive", and resume with `drop-unsent` choice during boot.
  rig.crash();
  rig.capabilities.setRules({ excludedFolders: [path("archive")] });
  rig.step({ kind: "start" });
  rig.step({
    kind: "user-choice",
    choice: { item: "excluded-folder", folder: path("archive"), choice: "drop-unsent" },
  });
  rig.run((effect) => effect.kind === "send" && effect.request.kind === "push");
  const remaining = rig
    .queue()
    .flatMap((item) =>
      item.kind === "create" && item.target.kind === "path" ? [item.target.path] : [],
    );
  assert.deepEqual(remaining, [path("notes/keep.md")]);
  assert.equal(rig.read(path("archive/queued.md")), C1, "local file is untouched");
});
