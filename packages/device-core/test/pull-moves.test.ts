/**
 * Moves applied over local work (T143: FR-050, machine-interface 5.5 rules 2, 2a and 3).
 *
 * Before a move is applied, the device compares the move's target path as well as the file. A local
 * file there that is not this file is recorded as a create first, and the move waits at the old path
 * until that create is acknowledged (SP-114). An unacknowledged edit is never overwritten: it
 * travels with its file to the new path (SP-113).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  C9,
  entry,
  F1,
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

const G1 = fileId("G1");
const G2 = fileId("G2");

/** A synced device with its start pull outstanding. R102 serves C3. */
function pulling(rig: Rig = Rig.synced()): Rig {
  rig.respondTransfer = serveContents(new Map([["R102", C3]]));
  rig.boot();
  return rig;
}

/** B's move of F1 to `to` as entry `seq`, with content `content` (C1 keeps F1's content). */
function moveOf(seq: number, to = B_MD, content = C1) {
  return entry({
    seq,
    path: to,
    content,
    kind: "move",
    changes: content === C1 ? ["path"] : ["path", "content"],
  });
}

type Apply = Extract<DeviceEffect, { kind: "vault-apply" }>;

const applies = (rig: Rig): Apply[] =>
  rig.emitted.filter((e): e is Apply => e.kind === "vault-apply");

const hashesAt = (rig: Rig, at: string): number =>
  rig.emitted.filter((e) => e.kind === "vault-hash" && e.path === at).length;

function answer(rig: Rig, results: OperationResult[], seen = pos(102)): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
}

function sentItem(rig: Rig, kind: QueueItem["kind"]): QueueItem {
  const item = rig.queue().find((q) => q.kind === kind);
  assert.ok(item !== undefined && item.status === "sent", `a sent ${kind}`);
  return item;
}

/** F1 is waiting at notes/a.md after rule 2a, with nothing in flight towards notes/b.md. */
function assertWaitsAtOldPath(rig: Rig): void {
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, A_MD, "the file stays at its old path");
  assert.equal(f?.needsCurrent, true, "it waits for the server's current revision");
  assert.equal(f?.appliedSeq, 101n, "the entry is applied by deferring it");
  assert.equal(f?.pending, null);
  assert.ok(!applies(rig).some((e) => e.intent.toPath === B_MD), "no move over the local file");
  assert.deepEqual(rig.snapshot().intents, []);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n, "the cursor passes the entry");
}

test("SP-114, FR-050, rule 2a: an unsynced local file at a move's target is recorded as a create before the move", () => {
  const rig = pulling();
  rig.vault.seedFile(B_MD, text(C9));
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) });
  assert.equal(rig.read(B_MD), C9, "the local file at the target is not overwritten");
  const create = rig.queue().find((q) => q.kind === "create");
  assert.equal(create?.contentHash, hashOf(C9), "it is queued as a create");
  assert.equal(rig.read(A_MD), C1);
  assertWaitsAtOldPath(rig);
  assert.ok(!rig.transfers.some((t) => t.kind === "download"), "nothing is downloaded");
});

test("rule 2a, FR-050: the target is compared before the move intent, never through a failed expectation", () => {
  const rig = pulling();
  rig.vault.seedFile(B_MD, text(C9));
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) });
  assert.equal(hashesAt(rig, B_MD), 1, "the target is compared once");
  assert.ok(!applies(rig).some((e) => e.intent.action === "move"), "no move intent was tried");
});

test("rule 2a, FR-050: a move with new content waits too, and downloads nothing over the local file", () => {
  const rig = pulling();
  rig.vault.seedFile(B_MD, text(C9));
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101, B_MD, C3)]) });
  assert.equal(rig.read(B_MD), C9);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.queue().find((q) => q.kind === "create")?.contentHash, hashOf(C9));
  assertWaitsAtOldPath(rig);
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C1), "the base is unchanged");
  assert.ok(!rig.transfers.some((t) => t.kind === "download"), "nothing is downloaded");
});

test("rule 2a, FR-050: rule 2a comes before rule 3, so an unacknowledged edit waits at its old path", () => {
  const rig = pulling();
  rig.vault.userSave(A_MD, text(C2));
  rig.vault.seedFile(B_MD, text(C9));
  rig.deliverEvents();
  assert.equal(rig.queue().find((q) => q.kind === "edit")?.contentHash, hashOf(C2));
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) });
  assert.equal(rig.read(A_MD), C2, "the edit is kept in place");
  assert.equal(rig.read(B_MD), C9, "the local file at the target is kept");
  assert.deepEqual(
    rig
      .queue()
      .map((q) => [q.kind, q.contentHash])
      .sort(),
    [
      ["create", hashOf(C9)],
      ["edit", hashOf(C2)],
    ],
    "the edit stays queued and the target's file is queued as a create",
  );
  assertWaitsAtOldPath(rig);
});

test("rule 2a, FR-050: a synced file of another file ID at the target is kept, and nothing new is recorded", () => {
  const g = binding({ fileId: G1, path: B_MD });
  const rig = pulling(Rig.synced({}, [g]));
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) });
  assert.equal(rig.read(B_MD), C1, "G keeps its file");
  assert.equal(rig.bindingOf(G1)?.path, B_MD);
  assert.deepEqual(rig.queue(), [], "G holds its base content, so nothing is recorded");
  assertWaitsAtOldPath(rig);
});

test("rule 2a, FR-050: a local change to another file at the target is recorded as that file's edit", () => {
  const g = binding({ fileId: G1, path: B_MD });
  const rig = pulling(Rig.synced({}, [g]));
  rig.vault.seedFile(B_MD, text(C9));
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) });
  assert.equal(rig.read(B_MD), C9);
  const [edit] = rig.queue();
  assert.equal(edit?.kind, "edit");
  assert.equal(edit?.contentHash, hashOf(C9));
  assert.deepEqual(edit?.target, { kind: "file", file: G1 });
  assertWaitsAtOldPath(rig);
});

test("rule 2a, SP-092: a free target is compared and the move is applied without a download", () => {
  const rig = pulling();
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) });
  assert.equal(hashesAt(rig, B_MD), 1, "the target is compared before the move");
  assert.equal(rig.read(B_MD), C1);
  assert.equal(rig.read(A_MD), null);
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, B_MD);
  assert.deepEqual(f?.base, rev("R101"));
  assert.equal(f?.needsCurrent, false);
  assert.deepEqual(rig.queue(), []);
  assert.ok(!rig.transfers.some((t) => t.kind === "download"));
});

test("rule 2a, FR-032: a new spelling of the file's own canonical key names the file itself, so it is not compared", () => {
  const respelled = path("notes/A.md");
  const rig = pulling();
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101, respelled)]) });
  assert.equal(hashesAt(rig, respelled), 0, "the file's own key is not a separate target");
  assert.equal(rig.bindingOf(F1)?.path, respelled);
  assert.equal(rig.read(respelled), C1);
  assert.deepEqual(rig.queue(), []);
});

test("SP-113, FR-050, rule 3: an unacknowledged edit follows its file to the new path and stays queued", () => {
  const rig = pulling();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [o1] = rig.queue();
  assert.ok(o1 !== undefined && o1.kind === "edit" && o1.contentHash === hashOf(C2));
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) });
  assert.equal(rig.read(B_MD), C2, "the local content C2 is carried to notes/b.md");
  assert.equal(rig.read(A_MD), null);
  const moved = applies(rig).find((e) => e.intent.action === "move");
  assert.equal(moved?.intent.expectedSource, hashOf(C2), "the move checks the content it carries");
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, B_MD);
  assert.deepEqual(f?.base, rev("R1"), "the edit's base is unchanged");
  assert.equal(f?.needsCurrent, true);
  assert.deepEqual(
    rig.queue().map((q) => [q.operationId, q.kind, q.contentHash]),
    [[o1.operationId, "edit", hashOf(C2)]],
    "O1 stays queued, and the carried content records no new change",
  );
  // After O1 is acknowledged, F holds C2 at notes/b.md.
  const sent = sentItem(rig, "edit");
  assert.equal(sent.operationId, o1.operationId);
  answer(rig, [
    {
      operationId: o1.operationId,
      outcome: "committed",
      revision: rev("R102"),
      contentHash: hashOf(C2),
      position: pos(102),
      file: F1,
      currentPath: B_MD,
    },
  ]);
  assert.equal(rig.read(B_MD), C2);
  const acked = rig.bindingOf(F1);
  assert.equal(acked?.path, B_MD);
  assert.equal(acked?.baseHash, hashOf(C2));
  assert.deepEqual(rig.queue(), []);
});

test("SP-113, FR-050, rule 2: an edit saved but not yet recorded is recorded first, then carried along the move", () => {
  const rig = pulling();
  // The save lands on disk with no event delivered, so only rule 2's comparison finds it.
  rig.vault.seedFile(A_MD, text(C2));
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) });
  assert.equal(rig.read(B_MD), C2);
  assert.equal(rig.read(A_MD), null);
  const [edit] = rig.queue();
  assert.equal(edit?.kind, "edit");
  assert.equal(edit?.contentHash, hashOf(C2));
  assert.deepEqual(edit?.base, rev("R1"), "recorded on the base held before the move");
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
});

test("rule 2a, FR-050: the waiting move is applied once the local file's create is acknowledged", () => {
  const rig = pulling();
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R101"),
    path: B_MD,
    content: C1,
  });
  rig.vault.seedFile(B_MD, text(C9));
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) });
  const create = sentItem(rig, "create");
  // F1 lives at notes/b.md on the server, so the create is kept as a conflict copy (Table C row 4).
  const copyPath = path("notes/b (conflict).md");
  answer(rig, [
    {
      operationId: create.operationId,
      outcome: "conflict-copy",
      copy: { file: G2, path: copyPath, revision: rev("RC") },
      contentHash: hashOf(C9),
      position: pos(102),
      file: F1,
    },
  ]);
  rig.answerPulls(pos(102));
  assert.equal(rig.read(copyPath), C9, "the local file moved to its copy's path");
  assert.equal(rig.bindingOf(G2)?.path, copyPath);
  assert.equal(rig.read(B_MD), C1, "F1 then took its server path");
  assert.equal(rig.read(A_MD), null);
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, B_MD);
  assert.equal(f?.needsCurrent, false);
  assert.deepEqual(rig.queue(), []);
});

/**
 * Seed 82: the user deletes F1 at `notes/a.md` (its delete is queued) and saves a new file there
 * (a queued create). Another device's move of F1 then arrives. The local file at `notes/a.md` is
 * the new file's, not F1's, so it never moves with F1: it stays where the user saved it.
 */
test("FR-050, rule 3: a pulled move never carries a new file the user saved where the moved file was deleted", () => {
  const rig = pulling();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["delete", "create"],
  );
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) });
  rig.run();
  assert.equal(rig.read(A_MD), C2, "the new file stays where the user saved it");
  assert.equal(rig.read(B_MD), null, "nothing moves to F1's new path");
  assert.ok(
    applies(rig).every((e) => e.intent.action !== "move"),
    "no move intent carries the new file",
  );
});
