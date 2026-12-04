/**
 * SC-005, FR-085, FR-073 (seed 1607): a local file whose reconcile offer was answered with a
 * conflict copy is not overwritten by the download of the server's file until the copy stands on
 * this device at its own path. A server put back to an older state after the answer has lost its
 * copy, and the pass cannot see it; the device still holds the bytes and offers them again.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { FileId, OperationResult, VaultPath } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import type { DeviceEffect } from "#src/effects.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  F1,
  hashOf,
  pos,
  Rig,
  type RigOptions,
  rejection,
  rev,
  text,
} from "./harness.js";

const COPY = "CC1" as FileId;
const COPY_PATH = `${A_MD}.copy-121` as VaultPath;

/** A device that lost its state with C2 at `notes/a.md`, where the server's F1 holds C1. */
function conflicted(options: RigOptions = {}): { rig: Rig; server: ReconcileServer } {
  const rig = new Rig(options);
  rig.vault.seedFile(A_MD, text(C2));
  const server = new ReconcileServer();
  server.files = [served("F1", A_MD, C1)];
  server.decide = (offer) => server.conflictCopy(offer, F1);
  return { rig, server };
}

type Stop = (effect: DeviceEffect) => boolean;

/** Drives the reconcile until it has finished, or an effect `stop` names is about to be performed. */
function drive(rig: Rig, server: ReconcileServer, stop: Stop = () => false): DeviceEffect | null {
  rig.respondTransfer = (request) => server.transfer(request, rig);
  const until: Stop = (effect) =>
    stop(effect) || (rig.state.phase.kind === "running" && effect.kind !== "device-commit");
  let open = rig.boot(until);
  for (let guard = 0; open === null && guard < 2_000; guard++) {
    if (rig.state.awaiting === null) break;
    open = rig.input({ kind: "response", response: server.respond(rig.lastSent()) }, until);
  }
  return open;
}

function finish(rig: Rig, server: ReconcileServer): void {
  drive(rig, server);
  assert.equal(rig.state.phase.kind, "running", "the reconcile finished");
  rig.run();
}

/** The steps the device handed to the vault, as action and path. */
function writes(rig: Rig): string[] {
  return rig.emitted.flatMap((effect) =>
    effect.kind === "vault-apply" ? [`${effect.intent.action} ${effect.intent.path}`] : [],
  );
}

/** The revisions the device asked to download. */
function downloads(rig: Rig): string[] {
  return rig.transfers.flatMap((request) =>
    request.kind === "download" && "revision" in request.source
      ? [request.source.revision.revision as string]
      : [],
  );
}

/** Every content in the vault. */
function contents(rig: Rig): (string | null)[] {
  return rig.vault.list().map((file) => rig.read(file.path));
}

function namesCopy(
  operationId: OperationResult["operationId"],
  at: VaultPath = COPY_PATH,
): OperationResult {
  return {
    operationId,
    outcome: "already-present",
    copy: { file: COPY, path: at, revision: rev("CRX") },
    contentHash: hashOf(C2),
    currentPath: at,
  };
}

/** The copy and the server's file both stand on the device, bound, and nothing is queued. */
function assertBothHeld(rig: Rig): void {
  assert.equal(rig.read(COPY_PATH), C2, "the user's bytes stand at the copy's path");
  assert.equal(rig.bindingOf(COPY)?.path, COPY_PATH);
  assert.equal(rig.bindingOf(COPY)?.needsCurrent, false, "the copy is held");
  assert.equal(rig.read(A_MD), C1, "the path took the server's content (SP-129)");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  assert.deepEqual(rig.snapshot().intents, []);
  assert.deepEqual(rig.queue(), [], "nothing is queued");
  assert.equal(rig.snapshot().state.offeredCopies, undefined);
}

test("seed 1607, SC-005: a server put back after the conflict-copy answer loses the copy, and the device still holds the user's bytes and offers them again", () => {
  const { rig, server } = conflicted();
  const transfer = server.transfer.bind(server);
  server.transfer = (request, r) => {
    if (request.kind === "download") {
      // The rollback: the copy the offer was answered with is gone, with no restore evidence.
      server.files = server.files.filter((f) => f.file === F1);
      server.held.clear();
      server.head = pos(120);
    }
    return transfer(request, r);
  };
  finish(rig, server);
  assert.equal(
    contents(rig).filter((content) => content === C2).length,
    1,
    "the user's bytes are on the device",
  );
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.state.awaiting?.kind, "pull");
  assert.equal(rig.snapshot().state.seen?.seq, 121n, "the first pull declares the lost position");
  const before = server.offers.length;
  // Its history check refuses it, and the next reconcile begins.
  rig.input({ kind: "response", response: rejection(rig.counter(), "cursor-expired") });
  server.decide = (offer) => server.commit(offer);
  server.drive(rig, () => rig.state.phase.kind === "running");
  // The server asks for the content first, then decides.
  const offered = new Set(server.offers.slice(before).map((o) => `${o.path} ${o.content.hash}`));
  assert.deepEqual(
    [...offered],
    [`${COPY_PATH} ${hashOf(C2)}`],
    "FR-085: the next reconcile restores the content to the server",
  );
  assert.ok(server.held.has(hashOf(C2)), "the bytes are on the server again");
});

test("SP-129: the copy is written before the path is replaced, from the offered bytes, with no download", () => {
  const { rig, server } = conflicted();
  finish(rig, server);
  assert.deepEqual(writes(rig), [`write ${COPY_PATH}`, `write ${A_MD}`]);
  assert.deepEqual(downloads(rig), ["R-F1"], "only the server's file was downloaded");
  assertBothHeld(rig);
});

test("Table K row 3: an answer already-present naming a copy made after the snapshot keeps the file as that copy", () => {
  const { rig, server } = conflicted();
  server.held.set(hashOf(C2), C2);
  server.decide = (offer) => namesCopy(offer.operationId);
  finish(rig, server);
  assert.deepEqual(writes(rig), [`write ${COPY_PATH}`, `write ${A_MD}`]);
  assertBothHeld(rig);
  assert.equal(rig.bindingOf(COPY)?.appliedSeq, 120n, "the first pull still applies its entry");
});

test("a copy the manifest lists and the device does not hold is written from the offered bytes first", () => {
  const { rig, server } = conflicted();
  server.files = [served("F1", A_MD, C1), served(COPY, COPY_PATH, C2, "CRX", 110)];
  server.decide = (offer) => namesCopy(offer.operationId);
  finish(rig, server);
  assert.deepEqual(writes(rig), [`write ${COPY_PATH}`, `write ${A_MD}`]);
  assert.deepEqual(downloads(rig), ["R-F1"]);
  assertBothHeld(rig);
});

test("two files with the same content, each answered with its own copy, are both kept as copies", () => {
  const { rig, server } = conflicted();
  const F2 = "F2" as FileId;
  rig.vault.seedFile(B_MD, text(C2));
  server.files = [served("F1", A_MD, C1), served("F2", B_MD, C3)];
  server.decide = (offer) => server.conflictCopy(offer, offer.path === A_MD ? F1 : F2);
  finish(rig, server);
  assert.deepEqual(contents(rig).sort(), [C1, C3, C2, C2].sort());
  assert.deepEqual(rig.queue(), []);
  const bound = rig.snapshot().bindings;
  assert.equal(bound.length, 4);
  assert.ok(bound.every((b) => !b.needsCurrent));
  assert.equal(bound.filter((b) => b.path !== A_MD && b.path !== B_MD).length, 2);
});

// Crashes between the steps.

for (const [name, at] of [
  ["before the copy is written", COPY_PATH],
  ["before the path is replaced", A_MD],
] as const) {
  for (const applied of [false, true]) {
    test(`crash ${name}, the step ${applied ? "applied with its result lost" : "not applied"}: the resumed reconcile ends with both files and one offer`, () => {
      const { rig, server } = conflicted();
      const open = drive(
        rig,
        server,
        (effect) => effect.kind === "vault-apply" && effect.intent.path === at,
      );
      assert.ok(open?.kind === "vault-apply");
      if (applied) rig.vault.applyIntent(open.intent);
      rig.crash();
      finish(rig, server);
      assertBothHeld(rig);
      assert.deepEqual(server.uploads, [hashOf(C2)], "FR-073: the bytes were sent once");
    });
  }
}

test("crash between the commit that binds the copy and its write: the resumed reconcile writes it first", () => {
  const { rig, server } = conflicted();
  const open = drive(
    rig,
    server,
    (effect) => effect.kind === "vault-hash" && effect.path === COPY_PATH,
  );
  assert.ok(open !== null);
  assert.equal(rig.bindingOf(COPY)?.needsCurrent, true);
  rig.crash();
  finish(rig, server);
  assertBothHeld(rig);
  assert.deepEqual(downloads(rig), ["R-F1"]);
});

// Near misses.

test("FR-071 (SP-143): a file the user changed before it is replaced is offered and never replaced on the old answer", () => {
  const { rig, server } = conflicted();
  let saved = false;
  const transfer = server.transfer.bind(server);
  server.transfer = (request, r) => {
    if (request.kind === "download" && !saved) {
      saved = true;
      rig.vault.userSave(A_MD, text(C3));
    }
    return transfer(request, r);
  };
  finish(rig, server);
  for (const content of [C1, C2, C3]) {
    assert.ok(contents(rig).includes(content), `${content} is held`);
  }
  assert.ok(server.held.has(hashOf(C3)), "the user's newer bytes reached the server");
});

test("near miss: a file the user deleted before the replace makes no copy on the device", () => {
  const { rig, server } = conflicted();
  server.decide = (offer) => {
    rig.vault.userDelete(A_MD);
    return server.conflictCopy(offer, F1);
  };
  finish(rig, server);
  assert.equal(rig.read(COPY_PATH), null);
  assert.equal(rig.read(A_MD), C1);
});

test("near miss, SP-131: matched-history names no copy, so the path is replaced as before", () => {
  const { rig, server } = conflicted();
  server.held.set(hashOf(C2), C2);
  server.decide = (offer) => ({
    operationId: offer.operationId,
    outcome: "matched-history",
    revision: rev("R0"),
    file: F1,
    contentHash: hashOf(C2),
  });
  finish(rig, server);
  assert.deepEqual(writes(rig), [`write ${A_MD}`]);
});

test("near miss: a copy this device already holds is not written again", () => {
  const { rig, server } = conflicted();
  rig.vault.seedFile(COPY_PATH, text(C2));
  server.files = [served("F1", A_MD, C1), served(COPY, COPY_PATH, C2, "CRX", 110)];
  server.decide = (offer) => namesCopy(offer.operationId);
  finish(rig, server);
  assert.deepEqual(writes(rig), [`write ${A_MD}`]);
  assertBothHeld(rig);
});

test("near miss: a copy at a path this device does not sync is not written, and the path is replaced as before", () => {
  const { rig, server } = conflicted({
    paths: new ScriptedPathPolicy({ outsideSyncedSet: ["archive"] }),
  });
  server.held.set(hashOf(C2), C2);
  server.decide = (offer) => namesCopy(offer.operationId, "archive/a.copy" as VaultPath);
  finish(rig, server);
  assert.deepEqual(writes(rig), [`write ${A_MD}`]);
  assert.equal(rig.bindingOf(COPY), undefined);
});

test("near miss (seeds 227, 557): a copy made at or before the snapshot that the manifest does not list is not bound", () => {
  const { rig, server } = conflicted();
  server.decide = (offer) => ({ ...server.conflictCopy(offer, F1), position: pos(119) });
  finish(rig, server);
  assert.equal(rig.bindingOf(COPY), undefined);
  assert.deepEqual(writes(rig), [`write ${A_MD}`]);
});

test("seed 129: the user deletes the copy after the pass wrote it, and only the copy is deleted", () => {
  const { rig, server } = conflicted();
  finish(rig, server);
  rig.vault.userDelete(COPY_PATH);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((item) => [item.kind, item.target.kind === "file" ? item.target.file : null]),
    [["delete", COPY]],
  );
});

test("a user's file at the copy's path is never overwritten, and the offered file is kept too", () => {
  const { rig, server } = conflicted();
  server.decide = (offer) => {
    if (offer.path !== A_MD) return server.commit(offer);
    rig.vault.userSave(COPY_PATH, text(C3));
    return server.conflictCopy(offer, F1);
  };
  finish(rig, server);
  assert.ok(contents(rig).includes(C2), "the offered bytes");
  assert.ok(contents(rig).includes(C3), "the user's file at the copy's path");
});
