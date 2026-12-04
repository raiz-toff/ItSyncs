/**
 * FR-073 (seed 119) design, across restarts and repeated reconciles: the offered-copy record is
 * durable, so a crash between the finish step and the scan still adopts the unchanged file as the
 * copy; a crash between the adoption and the device's own move to the copy's path finishes that
 * move once, with no upload, delete or move sent; and a reconcile that begins again clears the
 * earlier records, so the file is judged under the newer answer only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { FileId, OfferedCopy, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect, DeviceEffectResult } from "#src/effects.js";
import { ReconcileServer } from "./cold-start-harness.js";
import { A_MD, C2, F1, hashOf, Rig, rejection, text } from "./harness.js";

function lostWithLocal(): { rig: Rig; server: ReconcileServer } {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C2));
  const server = new ReconcileServer();
  server.files = [];
  return { rig, server };
}

/**
 * Drives a reconcile from `first` (a boot or an input) to its finish commit and stops before the
 * scan that follows it.
 */
function toFinish(
  rig: Rig,
  server: ReconcileServer,
  first: (stop: (effect: DeviceEffect) => boolean) => DeviceEffect | null,
): void {
  rig.respondTransfer = (request) => server.transfer(request, rig);
  const stop = (effect: { readonly kind: string }) =>
    rig.state.phase.kind === "running" && effect.kind !== "device-commit";
  let open = first(stop);
  for (let guard = 0; open === null && guard < 2_000; guard++) {
    if (rig.state.awaiting === null) break;
    open = rig.input({ kind: "response", response: server.respond(rig.lastSent()) }, stop);
  }
  assert.equal(rig.state.phase.kind, "running", "the reconcile finished");
  assert.equal(open?.kind, "vault-list", "stopped before the scan lists the vault");
}

function finishOnly(rig: Rig, server: ReconcileServer): void {
  toFinish(rig, server, (stop) => rig.boot(stop));
}

function onlyRecord(rig: Rig): OfferedCopy {
  const records = rig.snapshot().state.offeredCopies ?? [];
  assert.equal(records.length, 1, "one offered-copy record is durable");
  return records[0] as OfferedCopy;
}

function pushesSent(rig: Rig, from = 0) {
  return rig.sent.slice(from).filter((request) => request.kind === "push");
}

function moveApplies(effects: readonly DeviceEffect[]) {
  return effects.flatMap((effect) =>
    effect.kind === "vault-apply" && effect.intent.action === "move" ? [effect.intent] : [],
  );
}

/** The device holds the user's bytes as the copy, at the copy's path, and sends nothing for them. */
function assertAdopted(rig: Rig, server: ReconcileServer, record: OfferedCopy, sentBefore: number) {
  assert.equal(rig.bindingOf(record.copy.file)?.path, record.copy.path, "bound as the copy");
  assert.equal(rig.bindingOf(record.copy.file)?.pending ?? null, null, "the move is settled");
  assert.equal(rig.read(record.copy.path), C2, "the user's bytes are at the copy's path");
  assert.equal(rig.read(A_MD), null, "and only there");
  assert.deepEqual(rig.snapshot().intents, [], "no intent is left");
  assert.equal(rig.snapshot().state.offeredCopies, undefined, "the record ended when it was used");
  assert.deepEqual(rig.queue(), [], "nothing is queued: no create, delete or move");
  assert.deepEqual(pushesSent(rig, sentBefore), [], "no push was sent");
  assert.deepEqual(server.uploads, [hashOf(C2)], "the bytes were uploaded once, by the reconcile");
}

test("FR-073: a crash after the finish commit and before the scan keeps the record, and the restart adopts the unchanged file as the copy", () => {
  const { rig, server } = lostWithLocal();
  server.decide = (offer) => server.conflictCopy(offer, F1);
  finishOnly(rig, server);
  const record = onlyRecord(rig);
  rig.crash();
  assert.deepEqual(onlyRecord(rig), record, "the record survived the crash");
  const sentBefore = rig.sent.length;
  rig.boot();
  rig.deliverEvents();
  assertAdopted(rig, server, record, sentBefore);
});

test("FR-073: a crash after the adoption commit and before the move to the copy's path is applied completes the move once after the restart", () => {
  const { rig, server } = lostWithLocal();
  server.decide = (offer) => server.conflictCopy(offer, F1);
  finishOnly(rig, server);
  const record = onlyRecord(rig);
  const open = rig.run((effect) => effect.kind === "vault-apply");
  assert.equal(open?.kind, "vault-apply", "stopped before the move is applied");
  const store = rig.snapshot();
  assert.equal(store.state.offeredCopies, undefined, "the adoption is committed");
  assert.equal(rig.bindingOf(record.copy.file)?.pending?.path, record.copy.path);
  assert.equal(store.intents.length, 1, "the move is a durable intent");
  rig.crash();
  assert.equal(rig.read(A_MD), C2, "the file has not moved yet");
  const emittedBefore = rig.emitted.length;
  const sentBefore = rig.sent.length;
  rig.boot();
  rig.deliverEvents();
  assert.equal(
    moveApplies(rig.emitted.slice(emittedBefore)).length,
    1,
    "the move was applied once after the restart",
  );
  assertAdopted(rig, server, record, sentBefore);
});

test("FR-073: a crash after the move to the copy's path was applied and before its result was committed settles the move once after the restart", () => {
  const { rig, server } = lostWithLocal();
  server.decide = (offer) => server.conflictCopy(offer, F1);
  finishOnly(rig, server);
  const record = onlyRecord(rig);
  const open = rig.run((effect) => effect.kind === "vault-apply");
  assert.ok(open?.kind === "vault-apply");
  // The vault performs the move; the device crashes before it learns the result.
  rig.vault.applyIntent(open.intent);
  rig.crash();
  assert.equal(rig.read(record.copy.path), C2);
  const emittedBefore = rig.emitted.length;
  const sentBefore = rig.sent.length;
  rig.boot();
  rig.deliverEvents();
  assert.ok(
    moveApplies(rig.emitted.slice(emittedBefore)).length <= 1,
    "the move was redone at most once",
  );
  assertAdopted(rig, server, record, sentBefore);
});

/**
 * The first reconcile's record outlives its scan because the scan's read of the file returned
 * nothing; the first pull is then rejected `cursor-expired`, which begins a second reconcile.
 */
function secondReconcileWithRecordStanding(): {
  rig: Rig;
  server: ReconcileServer;
  first: OfferedCopy;
} {
  const { rig, server } = lostWithLocal();
  server.decide = (offer) => server.conflictCopy(offer, F1);
  finishOnly(rig, server);
  const first = onlyRecord(rig);
  const perform = rig.perform.bind(rig);
  let failed = false;
  rig.perform = (effect: DeviceEffect): DeviceEffectResult => {
    if (!failed && effect.kind === "vault-read" && effect.path === A_MD) {
      failed = true;
      return { effect: "vault-read", value: null };
    }
    return perform(effect);
  };
  rig.run();
  assert.ok(failed, "the scan's read of the file returned nothing");
  assert.deepEqual(onlyRecord(rig), first, "the first record still stands");
  assert.equal(rig.state.awaiting?.kind, "pull", "the first pull is outstanding");
  rig.input(
    { kind: "response", response: rejection(rig.counter(), "cursor-expired") },
    (effect) => effect.kind !== "device-commit",
  );
  assert.equal(rig.state.phase.kind, "cold-start", "a second reconcile began");
  assert.equal(
    rig.snapshot().state.offeredCopies,
    undefined,
    "the second reconcile cleared the first's records when it began",
  );
  // The second reconcile's manifest again lists nothing at the path or the first copy's path.
  server.files = [];
  server.offers.length = 0;
  return { rig, server, first };
}

/** Drives the second reconcile, begun and stopped by `secondReconcileWithRecordStanding`, to its finish. */
function finishSecond(rig: Rig, server: ReconcileServer): void {
  toFinish(rig, server, (stop) => rig.run(stop));
  assert.deepEqual(
    server.offers.map((offer) => [offer.path, offer.content.hash]),
    [[A_MD, hashOf(C2)]],
    "the second reconcile offered the file again",
  );
}

test("FR-073: two reconciles in a row; the second answers with a new file, so the file is that file and never the first copy", () => {
  const { rig, server, first } = secondReconcileWithRecordStanding();
  let newFile: FileId | null = null;
  server.decide = (offer) => {
    const result = server.commit(offer);
    newFile = result.outcome === "committed" ? (result.file ?? null) : null;
    return result;
  };
  finishSecond(rig, server);
  assert.equal(rig.snapshot().state.offeredCopies, undefined, "a committed answer carries nothing");
  rig.run();
  rig.deliverEvents();
  assert.ok(newFile !== null, "the second offer was answered committed");
  assert.equal(rig.bindingOf(newFile)?.path, A_MD, "the file is the second answer's new file");
  assert.equal(rig.bindingOf(first.copy.file), undefined, "never the first answer's copy");
  assert.equal(rig.read(A_MD), C2, "the user's bytes stay at the path");
  assert.equal(rig.read(first.copy.path), null, "nothing was moved to the first copy's path");
  assert.equal(rig.snapshot().state.offeredCopies, undefined);
  assert.deepEqual(rig.queue(), [], "nothing is queued for the file");
});

test("FR-073: two reconciles in a row; the second answers with another copy, so the file is adopted as that copy only", () => {
  const { rig, server, first } = secondReconcileWithRecordStanding();
  server.decide = (offer) => server.conflictCopy(offer, F1);
  finishSecond(rig, server);
  const records = rig.snapshot().state.offeredCopies ?? [];
  assert.equal(records.length, 1, "one record, from the second answer");
  const second = records[0] as OfferedCopy;
  assert.notEqual(second.copy.file, first.copy.file);
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.bindingOf(second.copy.file)?.path, second.copy.path, "the second copy");
  assert.equal(rig.bindingOf(first.copy.file), undefined, "not the first copy");
  assert.equal(rig.read(second.copy.path as VaultPath), C2);
  assert.equal(rig.read(first.copy.path), null);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.snapshot().state.offeredCopies, undefined);
  assert.deepEqual(rig.queue(), [], "nothing is queued for the file");
});
