import assert from "node:assert/strict";
import { test } from "node:test";
import { type Rejection, toServerTimeMs, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import {
  beginRebuildJournal,
  finishRebuildJournal,
  restoreOlderServer,
} from "#src/testing/index.js";
import { type Device, Harness } from "./support/harness.js";
import { createOp, E1, E9, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const A_MD = "a.md" as VaultPath;
const B_MD = "b.md" as VaultPath;
const DEVICES = new WeakMap<Harness, Device>();

/** A started server where device A has pushed `a.md` and the files are on disk. */
function serving(): Harness {
  const h = new Harness().start();
  const a = h.device();
  DEVICES.set(h, a);
  a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]);
  return h;
}

/** Device A of a server `serving` started, which keeps counting its requests. */
function deviceA(h: Harness): Device {
  return DEVICES.get(h) as Device;
}

function head(h: Harness): bigint {
  return h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT)?.head ?? -1n;
}

/** Everything a rebuild must leave alone: files, revisions, journal entries and content. */
function liveRecords(h: Harness) {
  const counters = h.store.mutationCounters();
  return {
    head: head(h),
    plain: h.store.plainPaths(VAULT).map((path) => [path, h.store.userRead(VAULT, path)]),
    journal: counters.journal,
    revisions: counters.revisions,
    files: counters.files,
    operations: counters.operations,
  };
}

test("FR-077, SP-157: restoring an older snapshot brings its journal back and the evidence reports it behind", () => {
  const h = serving();
  const before = h.store.snapshotDurable();
  const headBefore = head(h);
  deviceA(h).push([createOp(opId(2), "b.md", h.hold(text("two")), 3)]);
  assert.ok(head(h) > headBefore);
  const counted = h.store.mutationCounters();
  // Served state is recorded by the machine, so the evidence knows the later head.
  h.evidence.recordServed(h.store.journalState());

  h.store = restoreOlderServer(h.store, h.evidence, before);

  assert.equal(head(h), headBefore, "the journal is the older copy");
  assert.deepEqual(h.evidence.startupCheck(), { kind: "journal-behind" });
  const after = h.store.mutationCounters();
  assert.ok(after.journal >= counted.journal, "the counters keep rising across a restore (INV-8)");
});

test("FR-084: a snapshot stays as it was however much the store writes after it", () => {
  const h = serving();
  const before = h.store.snapshotDurable();
  const tables = before.tables;
  const files = tables.files.size;
  deviceA(h).push([createOp(opId(2), "b.md", h.hold(text("two")), 3)]);
  assert.equal(before.tables, tables);
  assert.equal(before.tables.files.size, files, "the copy saw none of the later writes");
});

test("FR-077: a restore keeps the newer plain files by default and can bring the older ones back", () => {
  const kept = serving();
  const copy = kept.store.snapshotDurable();
  deviceA(kept).push([createOp(opId(2), "b.md", kept.hold(text("two")), 3)]);
  kept.store = restoreOlderServer(kept.store, kept.evidence, copy);
  assert.deepEqual(kept.store.plainPaths(VAULT), [A_MD, B_MD], "only the database went back");

  const restored = serving();
  const older = restored.store.snapshotDurable();
  deviceA(restored).push([createOp(opId(2), "b.md", restored.hold(text("two")), 3)]);
  restored.store.userWrite(VAULT, A_MD, text("changed later"));
  restored.store = restoreOlderServer(restored.store, restored.evidence, older, {
    plainFiles: "restore",
  });
  assert.deepEqual(restored.store.plainPaths(VAULT), [A_MD]);
  assert.deepEqual(restored.store.userRead(VAULT, A_MD), text("one"));
});

test("FR-010: the secret's generation comes back with the restored state", () => {
  const h = serving();
  const copy = h.store.snapshotDurable();
  h.store.replaceSecret();
  assert.equal(h.store.loadBoot().secretStatus, "replaced");
  h.store = restoreOlderServer(h.store, h.evidence, copy);
  assert.equal(h.store.loadBoot().secretStatus, "current");
});

test("FR-084, FR-080: while rebuild-journal runs sync is unavailable, and the hold survives a restart", () => {
  const h = serving();
  const headBefore = head(h);
  beginRebuildJournal(h.store, h.evidence);
  assert.ok(h.store.rebuildRunning());
  assert.deepEqual(h.evidence.startupCheck(), { kind: "hold", reason: "rebuild-running" });

  h.restart();
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "rebuild-running");
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "rebuild-running" });
  const a = deviceA(h);
  const answer = a.send(a.pullBody()) as Rejection;
  assert.equal(answer.code, "sync-unavailable");
  assert.equal(answer.reason, "rebuild-running");
  assert.equal(head(h), headBefore, "no sequence is assigned while held");
  assert.deepEqual(h.evidence.crash().startupCheck(), { kind: "hold", reason: "rebuild-running" });
});

test("FR-084, SP-167: rebuild-journal ends with a new epoch, tokens suspended and no file deleted", () => {
  const h = serving();
  const before = liveRecords(h);
  beginRebuildJournal(h.store, h.evidence);
  const epoch = finishRebuildJournal(h.store, h.evidence);

  const boot = h.store.loadBoot();
  assert.notEqual(epoch, E1);
  assert.equal(boot.meta.currentEpoch, epoch);
  assert.equal(boot.meta.syncHold, null, "the hold ends with the rebuild");
  assert.equal(
    boot.meta.devicesSuspendedSince,
    epoch,
    "earlier tokens wait for the owner (FR-083)",
  );
  assert.equal(boot.meta.evidenceAcceptPending, false);
  const records = new Map(boot.epochs.map((record) => [record.epoch, record]));
  assert.equal(records.get(E1)?.status, "earlier");
  assert.deepEqual(
    { status: records.get(epoch)?.status, cause: records.get(epoch)?.cause },
    { status: "current", cause: "rebuild-journal" },
  );
  assert.equal(boot.epochs.filter((record) => record.status === "current").length, 1);
  assert.deepEqual(liveRecords(h), before, "no file, revision, entry or delete is written");
  assert.deepEqual(h.evidence.startupCheck(), { kind: "ok" }, "the rebuilt journal is accepted");
  assert.equal(h.evidence.rebuildRunning(), false);
});

test("FR-084, FR-083: after the rebuild a device holding the old epoch is suspended and pushes nothing", () => {
  const h = serving();
  const a = deviceA(h);
  beginRebuildJournal(h.store, h.evidence);
  finishRebuildJournal(h.store, h.evidence);
  h.restart();
  assert.equal(h.state.phase.kind, "serving");
  const headBefore = head(h);
  const answer = a.send(a.pushBody([createOp(opId(5), "c.md", h.hold(text("c2")), 3)]));
  assert.equal((answer as Rejection).code, "device-suspended");
  assert.equal(head(h), headBefore);
});

test("FR-084, FR-078: a rebuild stopped after its epoch commit leaves the evidence acceptance pending", () => {
  const h = serving();
  beginRebuildJournal(h.store, h.evidence);
  const epoch = finishRebuildJournal(h.store, h.evidence, { stopAfter: "epoch-committed" });
  const reopened = h.store.crash();
  const meta = reopened.loadBoot().meta;
  assert.equal(meta.currentEpoch, epoch);
  assert.equal(meta.evidenceAcceptPending, true, "startup step 2 finishes it with no second epoch");
  assert.equal(meta.syncHold, null);
  reopened.finishEvidenceAccept();
  assert.equal(reopened.loadBoot().meta.evidenceAcceptPending, false);
});

test("FR-077: an epoch made by a rebuild is never made again, even after the state is restored", () => {
  const h = serving();
  const copy = h.store.snapshotDurable();
  beginRebuildJournal(h.store, h.evidence);
  const first = finishRebuildJournal(h.store, h.evidence);
  h.store = restoreOlderServer(h.store, h.evidence, copy);
  assert.equal(h.store.loadBoot().meta.currentEpoch, E1, "the copy predates the rebuild");
  beginRebuildJournal(h.store, h.evidence);
  const second = finishRebuildJournal(h.store, h.evidence);
  assert.notEqual(second, first);
});

test("FR-084: the rebuild takes a given epoch, and refuses one already used", () => {
  const h = serving();
  beginRebuildJournal(h.store, h.evidence);
  assert.throws(() => h.store.finishRebuildJournal(E1), /used before/);
  assert.equal(finishRebuildJournal(h.store, h.evidence, { epoch: E9 }), E9);
  assert.throws(() => h.store.finishRebuildJournal(), /no rebuild-journal is running/);
});

test("FR-080: rebuild-journal does not start under another hold, and starting it twice is harmless", () => {
  const h = serving();
  beginRebuildJournal(h.store, h.evidence);
  beginRebuildJournal(h.store, h.evidence);
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "rebuild-running");
  finishRebuildJournal(h.store, h.evidence);

  const held = serving();
  const vault = held.store.loadBoot().vaults[0];
  assert.ok(vault !== undefined);
  held.store.commit({
    vault: VAULT,
    expect: { head: vault.head, files: [] },
    meta: {
      ...held.store.loadBoot().meta,
      syncHold: { reason: "restore-suspected", startedAt: toServerTimeMs(1), evidenceEpochs: [] },
    },
  });
  assert.throws(() => held.store.beginRebuildJournal(), /restore-suspected/);
});
