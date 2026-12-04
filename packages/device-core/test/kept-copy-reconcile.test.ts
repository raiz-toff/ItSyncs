/**
 * FR-045, data-model KeptCopy (owner ruling of 2026-12-01 applied to a reconcile; seed 3676). The device
 * holds F2 at daily/b.md, a folder its rules exclude. The file is deleted on the server, and the device
 * never pulls that delete: its cursor expired, so it reconciles, under its exclusion. The manifest does
 * not list the file and nothing in the folder is offered. When the rules included daily/ again the
 * untouched copy was sent as a new file, which brought the deleted file back for every device. It stays,
 * is not sent, and the user is told.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { binding, C1, C9, E2, fileId, hashOf, path, Rig, rejection, text } from "./harness.js";

const F2 = fileId("F2");
const DAILY_B = path("daily/b.md");
const EXCLUDED = { excludedFolders: [path("daily")] };

/** A device that holds F2 at daily/b.md, excluded or not, and is told its cursor expired. */
function expired(rules: { excludedFolders: ReturnType<typeof path>[] } = EXCLUDED): Rig {
  const rig = Rig.synced({ capabilities: { rules } }, [binding({ fileId: F2, path: DAILY_B })]);
  rig.boot();
  rig.input({ kind: "response", response: rejection(rig.counter(), "cursor-expired") });
  assert.equal(rig.state.phase.kind, "cold-start");
  return rig;
}

/** The server after the delete of F2: only F1 is live. */
function withoutF2(): ReconcileServer {
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1")];
  return server;
}

function reconcile(rig: Rig, server: ReconcileServer): void {
  server.drive(rig, () => rig.state.phase.kind === "running");
  rig.answerPulls(server.head);
  rig.deliverEvents();
}

function include(rig: Rig, server: ReconcileServer): void {
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  rig.deliverEvents();
  rig.answerPulls(server.head);
}

const sent = (rig: Rig): string[] => rig.queue().map((q) => `${q.kind} ${q.contentHash}`);

test("seed 3676: the untouched copy of a file deleted before a reconcile under the exclusion is not sent when the folder is included", () => {
  const rig = expired();
  const server = withoutF2();
  reconcile(rig, server);
  assert.equal(server.offers.length, 0);
  assert.deepEqual(rig.snapshot().state.keptCopies, [
    { file: F2, path: DAILY_B, contentHash: hashOf(C1), told: false },
  ]);
  include(rig, server);
  assert.deepEqual(sent(rig), []);
  assert.equal(rig.read(DAILY_B), C1);
  assert.equal(rig.notices.filter((code) => code === "kept-copy").length, 1);
  assert.deepEqual(rig.snapshot().state.keptCopies, [
    { file: F2, path: DAILY_B, contentHash: hashOf(C1), told: true },
  ]);
});

test("the user's choice still sends it, and so does an edit", () => {
  const chosen = expired();
  const server = withoutF2();
  reconcile(chosen, server);
  include(chosen, server);
  chosen.input({
    kind: "user-choice",
    choice: { item: "kept-copy", path: DAILY_B, choice: "send" },
  });
  assert.deepEqual(sent(chosen), [`create ${hashOf(C1)}`]);
  const edited = expired();
  const other = withoutF2();
  reconcile(edited, other);
  include(edited, other);
  edited.vault.userSave(DAILY_B, text(C9));
  edited.deliverEvents();
  assert.deepEqual(sent(edited), [`create ${hashOf(C9)}`]);
});

test("a crash between the reconcile's begin and its manifest keeps the record", () => {
  const rig = expired();
  const server = withoutF2();
  server.drive(rig, () => server.begins.length === 1);
  rig.crash();
  rig.boot();
  reconcile(rig, server);
  include(rig, server);
  assert.deepEqual(sent(rig), []);
  assert.equal(rig.read(DAILY_B), C1);
});

test("near miss: a file the manifest still lists is not a deleted one, and no record of a copy stands", () => {
  const rig = expired();
  const server = withoutF2();
  server.files.push(served("F2", "daily/b.md", C1, "R1"));
  reconcile(rig, server);
  assert.equal(rig.snapshot().state.keptCopies, undefined);
  include(rig, server);
  assert.equal(rig.snapshot().state.keptCopies, undefined);
  assert.equal(rig.notices.filter((code) => code === "kept-copy").length, 0);
  assert.equal(rig.read(DAILY_B), C1);
});

test("near miss: a reconcile that begins under another epoch says nothing of a delete, and the file is sent as before", () => {
  const rig = Rig.synced({ capabilities: { rules: EXCLUDED } }, [
    binding({ fileId: F2, path: DAILY_B }),
  ]);
  rig.boot();
  const server = withoutF2();
  server.epoch = E2;
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  reconcile(rig, server);
  assert.equal(rig.snapshot().state.keptCopies, undefined);
  include(rig, server);
  assert.deepEqual(sent(rig), [`create ${hashOf(C1)}`]);
});

test("near miss: what the user saved there before the reconcile is sent", () => {
  const rig = Rig.synced({ capabilities: { rules: EXCLUDED } }, [
    binding({ fileId: F2, path: DAILY_B }),
  ]);
  rig.boot();
  rig.vault.userSave(DAILY_B, text(C9));
  rig.input({ kind: "response", response: rejection(rig.counter(), "cursor-expired") });
  const server = withoutF2();
  reconcile(rig, server);
  include(rig, server);
  assert.deepEqual(sent(rig), [`create ${hashOf(C9)}`]);
  assert.equal(rig.read(DAILY_B), C9);
});

test("near miss: a file in a folder the rules do not exclude is offered, and the server decides", () => {
  const rig = expired({ excludedFolders: [] });
  const server = withoutF2();
  server.held.set(hashOf(C1), C1);
  reconcile(rig, server);
  assert.deepEqual(
    server.offers.map((o) => `${o.path} ${o.content.hash} ${o.fromQueuedOperation}`),
    [`${DAILY_B} ${hashOf(C1)} false`],
  );
  assert.equal(rig.snapshot().state.keptCopies, undefined);
});
