/**
 * FR-073: a local file whose reconcile offer the server answered with a conflict copy (or
 * `already-present` naming a copy), at a path where the device has no binding, is adopted as that
 * copy when it is next read unchanged, and is not sent again as a new file (seed 119). The record
 * is `DeviceSyncState.offeredCopies`; the near misses are the cases where it must not be used.
 *
 * The first two tests and the first three near misses are those of the audit of the same fault,
 * with their assertions unchanged.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { FileId, OperationResult, QueueItem, VaultPath } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import { emptySnapshot, enterColdStart, recordColdStart } from "../src/cold-start/triggers.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, C1, C2, C3, F1, hashOf, Rig, rev, seq, syncState, text } from "./harness.js";

const COPY_PATH = `${A_MD}.copy` as VaultPath;
const COPY = "CCX" as FileId;

/** A device that lost its state, with one local file holding C2 at `notes/a.md`. */
function lostWithLocal(): { rig: Rig; server: ReconcileServer } {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C2));
  const server = new ReconcileServer();
  // The manifest lists nothing at the path: the server's file there is newer than the snapshot.
  server.files = [];
  return { rig, server };
}

/** Runs the reconcile to its finish step, then the scan and every waiting vault event. */
function reconcile(rig: Rig, server: ReconcileServer): void {
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.state.phase.kind, "running", "the reconcile finished");
  rig.deliverEvents();
}

/** The queued creates that would send `content` again from `notes/a.md`. */
function sentAgain(rig: Rig, content: string): QueueItem[] {
  return rig
    .queue()
    .filter(
      (item) =>
        item.kind === "create" &&
        item.target.kind === "path" &&
        item.target.path === A_MD &&
        item.contentHash === hashOf(content),
    );
}

/** The paths where the user's bytes still stand locally (the copy's path is the server's choice). */
function standsAt(rig: Rig, content: string): VaultPath[] {
  return rig.vault
    .list()
    .map((file) => file.path)
    .filter((at) => rig.read(at) === content);
}

function alreadyPresentNamingCopy(operationId: OperationResult["operationId"]): OperationResult {
  return {
    operationId,
    outcome: "already-present",
    copy: { file: COPY, path: COPY_PATH, revision: rev("CRX") },
    contentHash: hashOf(C2),
    currentPath: COPY_PATH,
  };
}

test("audit, FR-073 (seed 119): a local file answered conflict-copy at a path with no binding is not sent again as a create", () => {
  const { rig, server } = lostWithLocal();
  let offers = 0;
  server.decide = (offer) => {
    offers++;
    return server.conflictCopy(offer, F1);
  };
  reconcile(rig, server);
  assert.equal(offers, 1, "the file was offered once and answered conflict-copy");
  assert.notDeepEqual(standsAt(rig, C2), [], "the user's bytes are still on the device");
  assert.deepEqual(
    sentAgain(rig, C2).map((item) => item.kind),
    [],
    "FR-073: the offered content is not queued a second time from the same path",
  );
});

test("audit, FR-073, Table K row 3: a local file answered already-present naming a copy, with no binding at the path and the copy not yet on the device, is not sent again", () => {
  const { rig, server } = lostWithLocal();
  server.held.set(hashOf(C2), C2);
  server.decide = (offer) => alreadyPresentNamingCopy(offer.operationId);
  reconcile(rig, server);
  assert.notDeepEqual(standsAt(rig, C2), [], "the user's bytes are still on the device");
  assert.deepEqual(
    sentAgain(rig, C2).map((item) => item.kind),
    [],
    "FR-073: the content the server already holds as a copy made from this path is not sent again",
  );
});

// Near misses. The first three pass on the unchanged code and must pass after the fix.

test("near miss, FR-071: the file was changed after the answer, so its new content is a new file and nothing is bound at the path", () => {
  const { rig, server } = lostWithLocal();
  server.decide = (offer) => {
    // The user saves again while the answer is on its way. The event waits until the finish step.
    rig.vault.userSave(A_MD, text(C3));
    return server.conflictCopy(offer, F1);
  };
  reconcile(rig, server);
  assert.equal(rig.read(A_MD), C3, "the user's newer bytes are untouched");
  assert.deepEqual(
    rig
      .queue()
      .filter((item) => item.kind === "create")
      .map((item) => item.contentHash),
    [hashOf(C3)],
    "the new content is offered as a new file (FR-071)",
  );
  assert.deepEqual(
    rig.snapshot().bindings.filter((b) => b.path === A_MD),
    [],
    "no server file is bound at the path on the strength of the old answer",
  );
});

test("near miss (seed 129): the file left the path after the answer, so nothing is bound, missing or queued there", () => {
  const { rig, server } = lostWithLocal();
  server.decide = (offer) => {
    rig.vault.userDelete(A_MD);
    return server.conflictCopy(offer, F1);
  };
  reconcile(rig, server);
  const store = rig.snapshot();
  assert.deepEqual(
    store.bindings.filter((b) => b.path === A_MD),
    [],
    "no binding stands at the offered path",
  );
  assert.deepEqual(store.missing, [], "no file is reported missing there");
  assert.deepEqual(
    store.queue.filter((item) => item.kind === "delete" || item.kind === "move"),
    [],
    "no delete or move is queued for a file the device never bound",
  );
  // A file the user puts there later is the user's new file, never the copy.
  rig.vault.userSave(A_MD, text(C1));
  rig.deliverEvents();
  const created = rig.queue().filter((item) => item.kind === "create");
  assert.deepEqual(
    created.map((item) => item.contentHash),
    [hashOf(C1)],
    "content saved at the path afterwards is a new file",
  );
  assert.deepEqual(
    rig.snapshot().bindings.filter((b) => b.path === A_MD),
    [],
    "and it is not bound to the copy of the file that left",
  );
});

test("near miss, SP-129: with the manifest's file bound at the path, the reconcile itself replaces the local file and nothing is sent again", () => {
  const { rig, server } = lostWithLocal();
  server.files = [served("F1", "notes/a.md", C1)];
  server.decide = (offer) => server.conflictCopy(offer, F1);
  reconcile(rig, server);
  assert.equal(rig.read(A_MD), C1, "the path took the server's content (FR-071)");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.deepEqual(
    rig.queue().filter((item) => item.kind === "create"),
    [],
  );
});

// The record: when it is written, used and ended (FR-073).

/** Runs the reconcile to its finish step and stops before the scan that follows it. */
function finishOnly(rig: Rig, server: ReconcileServer): void {
  rig.respondTransfer = (request) => server.transfer(request, rig);
  const stop = (effect: { readonly kind: string }) =>
    rig.state.phase.kind === "running" && effect.kind !== "device-commit";
  let open = rig.boot(stop);
  for (let guard = 0; open === null && guard < 2_000; guard++) {
    if (rig.state.awaiting === null) break;
    open = rig.input({ kind: "response", response: server.respond(rig.lastSent()) }, stop);
  }
  assert.equal(rig.state.phase.kind, "running", "the reconcile finished");
}

test("FR-073 (seed 119): the finish step carries the answer's copy, and the unchanged file read next is bound as that copy and moved to its path", () => {
  const { rig, server } = lostWithLocal();
  server.decide = (offer) => server.conflictCopy(offer, F1);
  finishOnly(rig, server);
  const carried = rig.snapshot().state.offeredCopies ?? [];
  assert.deepEqual(
    carried.map((r) => [r.path, r.contentHash]),
    [[A_MD, hashOf(C2)]],
  );
  assert.deepEqual(rig.snapshot().bindings, [], "nothing is bound until the file is read");
  rig.deliverEvents();
  const copyFile = carried[0]?.copy.file as FileId;
  const copyPath = carried[0]?.copy.path as VaultPath;
  assert.equal(rig.bindingOf(copyFile)?.path, copyPath, "the file is the copy, at the copy's path");
  assert.equal(rig.read(copyPath), C2);
  assert.equal(rig.snapshot().state.offeredCopies, undefined, "the record ended when it was used");
  assert.deepEqual(
    rig.queue().filter((item) => item.contentHash === hashOf(C2)),
    [],
    "nothing is queued for the offered bytes",
  );
});

test("FR-071: the file changed after the answer ends the record, and the new bytes are an ordinary create", () => {
  const { rig, server } = lostWithLocal();
  server.decide = (offer) => {
    rig.vault.userSave(A_MD, text(C3));
    return server.conflictCopy(offer, F1);
  };
  reconcile(rig, server);
  assert.equal(rig.snapshot().state.offeredCopies, undefined);
  assert.deepEqual(
    rig
      .queue()
      .filter((item) => item.kind === "create")
      .map((item) => item.contentHash),
    [hashOf(C3)],
  );
});

test("seed 129: the file gone after the answer ends the record at the scan, so a file saved there later is a new file", () => {
  const { rig, server } = lostWithLocal();
  server.decide = (offer) => {
    rig.vault.userDelete(A_MD);
    return server.conflictCopy(offer, F1);
  };
  reconcile(rig, server);
  assert.equal(rig.snapshot().state.offeredCopies, undefined, "the scan did not list the file");
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    sentAgain(rig, C2).map((item) => item.kind),
    ["create"],
    "the same bytes saved again after the record ended are the user's new file",
  );
});

test("FR-073: another file bound at the path by the finish carries nothing", () => {
  const { rig, server } = lostWithLocal();
  server.files = [served("F1", "notes/a.md", C1)];
  server.decide = (offer) => server.conflictCopy(offer, F1);
  finishOnly(rig, server);
  assert.equal(rig.snapshot().state.offeredCopies, undefined);
});

test("FR-073: a copy whose file the manifest already bound carries nothing", () => {
  const { rig, server } = lostWithLocal();
  server.files = [served(COPY, COPY_PATH, C2, "CRX", 110)];
  server.decide = (offer) => alreadyPresentNamingCopy(offer.operationId);
  finishOnly(rig, server);
  assert.equal(rig.snapshot().state.offeredCopies, undefined);
});

test("FR-073: a copy at a path this device does not sync carries nothing", () => {
  const rig = new Rig({ paths: new ScriptedPathPolicy({ outsideSyncedSet: ["archive"] }) });
  rig.vault.seedFile(A_MD, text(C2));
  const server = new ReconcileServer();
  server.files = [];
  server.held.set(hashOf(C2), C2);
  server.decide = (offer) => ({
    ...alreadyPresentNamingCopy(offer.operationId),
    copy: { file: COPY, path: "archive/a.copy" as VaultPath, revision: rev("CRX") },
  });
  finishOnly(rig, server);
  assert.equal(rig.snapshot().state.offeredCopies, undefined);
});

test("FR-073: a reconcile that begins again clears the list", () => {
  const rig = new Rig();
  const record = {
    path: A_MD,
    contentHash: hashOf(C2),
    copy: { file: COPY, path: COPY_PATH, revision: rev("CRX") },
    copySeq: seq(130),
    through: seq(130),
  };
  const store = emptySnapshot(syncState({ offeredCopies: [record] }));
  const entered = enterColdStart({ ...rig.state, store }, "rejected-unverified");
  const begun = recordColdStart(entered, rig.env);
  const commits = begun.outbox.flatMap((effect) =>
    effect.kind === "device-commit" ? [effect.transaction] : [],
  );
  assert.equal(commits.length, 1, "the begin is one commit");
  assert.ok(commits[0]?.state !== undefined, "the commit carries the sync state");
  assert.equal(commits[0]?.state?.offeredCopies, undefined, "cleared when the reconcile began");
});
