/**
 * Startup steps 2 and 2a (machine-interface section 4.3): a journal behind the evidence and a
 * replaced secret each get a new epoch before any request is answered, and a crash anywhere in
 * those steps never assigns a second one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type EpochId, isEpochId, type Rejection, toSeq } from "@obsidockd/protocol";
import { genesis } from "#src/journal/chain.js";
import type { EpochRecord } from "#src/ports/index.js";
import { beginRebuildJournal, finishRebuildJournal } from "#src/testing/index.js";
import { Harness } from "./support/harness.js";
import { E1, VAULT } from "./support/requests.js";

class Crash extends Error {}

function kinds(h: Harness, from = 0): string[] {
  return h.effects.slice(from).map((e) => e.kind);
}

/** The evidence says the server once served head 5, and the journal holds only head 0. */
function restoredOlder(h: Harness): void {
  h.evidence.recordServed({
    epoch: E1,
    vaults: [{ vault: VAULT, head: toSeq(5n), headCheck: genesis("elsewhere") }],
  });
}

function epochRecords(h: Harness): readonly EpochRecord[] {
  return h.store.loadBoot().epochs;
}

function current(h: Harness): EpochId {
  return h.store.loadBoot().meta.currentEpoch;
}

function commits(h: Harness, from = 0) {
  return h.effects
    .slice(from)
    .flatMap((e) => (e.kind === "commit" ? [e.transaction] : []))
    .filter((t) => t.meta !== undefined || t.epochs !== undefined);
}

test("FR-082, SP-157: a journal behind the evidence gets a new epoch before any request", () => {
  const h = new Harness();
  restoredOlder(h);
  h.step({ kind: "start" });
  const a = h.device();
  h.step({ kind: "request", connection: "early", token: a.token, body: a.pullBody() });
  h.pump();
  assert.deepEqual(kinds(h).slice(0, 6), [
    "load-boot",
    "startup-check",
    "commit",
    "accept-journal",
    "commit",
    "read-pending",
  ]);
  const epoch = current(h);
  assert.notEqual(epoch, E1);
  assert.ok(isEpochId(epoch));
  assert.deepEqual(h.state.phase, { kind: "serving", epoch, vaultIds: [VAULT] });
  const answer = h.sent.find((m) => m.to === "connection" && m.connection === "early");
  assert.ok(answer?.to === "connection");
  assert.equal(answer.response.epoch, epoch, "the first answer already carries the new epoch");
});

test("FR-077, FR-116: the new epoch is never used before, and the old one is kept as earlier", () => {
  const h = new Harness();
  restoredOlder(h);
  h.start();
  const records = epochRecords(h);
  const epoch = current(h);
  assert.deepEqual(
    records.map((r) => [r.epoch, r.status, r.origin, r.cause]).sort(),
    [
      [E1, "earlier", "issued", "first-start"],
      [epoch, "current", "issued", "restore-detected"],
    ].sort(),
  );
  assert.equal(records.filter((r) => r.status === "current").length, 1);
});

test("FR-083: the new epoch's commit suspends earlier tokens with evidenceAcceptPending set", () => {
  const h = new Harness();
  restoredOlder(h);
  h.start();
  const [first, second] = commits(h);
  const epoch = current(h);
  assert.equal(first?.meta?.currentEpoch, epoch);
  assert.equal(first?.meta?.evidenceAcceptPending, true);
  assert.equal(first?.meta?.devicesSuspendedSince, epoch);
  assert.ok(first?.epochs?.some((r) => r.epoch === epoch && r.status === "current"));
  assert.equal(second?.meta?.evidenceAcceptPending, false, "cleared after accept-journal");
  assert.equal(second?.epochs, undefined);
  const meta = h.store.loadBoot().meta;
  assert.equal(meta.evidenceAcceptPending, false);
  assert.equal(meta.devicesSuspendedSince, epoch);
  const a = h.device();
  const answer = a.send(a.pullBody()) as Rejection;
  assert.equal(answer.code, "device-suspended", "check 3 comes before the epoch check");
});

test("FR-082: accept-journal names the new epoch and every vault's head", () => {
  const h = new Harness();
  restoredOlder(h);
  h.start();
  const accept = h.effects.find((e) => e.kind === "accept-journal");
  assert.ok(accept?.kind === "accept-journal");
  assert.deepEqual(accept.served, {
    epoch: current(h),
    vaults: [{ vault: VAULT, head: toSeq(0n), headCheck: genesis(VAULT) }],
  });
});

test("FR-078, SP-156: a restart after the journal was accepted keeps the epoch", () => {
  const h = new Harness();
  restoredOlder(h);
  h.start();
  const epoch = current(h);
  const mark = h.effects.length;
  h.restart();
  assert.equal(current(h), epoch);
  assert.deepEqual(commits(h, mark), [], "no epoch commit at the second start");
  assert.equal(epochRecords(h).length, 2);
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-078: a plain restart with the journal intact never changes the epoch", () => {
  const h = new Harness().start();
  h.restart();
  assert.equal(current(h), E1);
  assert.deepEqual(commits(h), []);
  assert.ok(!kinds(h).includes("accept-journal"));
});

test("FR-078: a crash before accept-journal finishes the accept at restart with no second epoch", () => {
  const h = new Harness();
  restoredOlder(h);
  h.before("accept-journal", () => {
    throw new Crash();
  });
  assert.throws(() => h.start(), Crash);
  const epoch = current(h);
  assert.notEqual(epoch, E1);
  assert.equal(h.store.loadBoot().meta.evidenceAcceptPending, true);
  const mark = h.effects.length;
  h.restart();
  assert.deepEqual(kinds(h, mark).slice(0, 5), [
    "load-boot",
    "accept-journal",
    "commit",
    "startup-check",
    "read-pending",
  ]);
  assert.equal(current(h), epoch, "the epoch the crash left is kept");
  assert.equal(epochRecords(h).filter((r) => r.cause === "restore-detected").length, 1);
  assert.equal(h.store.loadBoot().meta.evidenceAcceptPending, false);
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-078: a crash after accept-journal and before the flag clears assigns no second epoch", () => {
  const h = new Harness();
  restoredOlder(h);
  h.before("accept-journal", () =>
    h.before("commit", () => {
      throw new Crash();
    }),
  );
  assert.throws(() => h.start(), Crash);
  const epoch = current(h);
  h.restart();
  assert.equal(current(h), epoch);
  assert.equal(epochRecords(h).length, 2);
  assert.equal(h.store.loadBoot().meta.evidenceAcceptPending, false);
});

test("FR-082: a crash before the new epoch commits assigns exactly one at restart", () => {
  const h = new Harness();
  restoredOlder(h);
  h.before("commit", () => {
    throw new Crash();
  });
  assert.throws(() => h.start(), Crash);
  assert.equal(current(h), E1, "nothing was committed");
  h.restart();
  assert.notEqual(current(h), E1);
  assert.equal(epochRecords(h).filter((r) => r.cause === "restore-detected").length, 1);
});

test("FR-124: a new epoch whose precondition fails starts again from load-boot", () => {
  const h = new Harness();
  restoredOlder(h);
  h.store.failNextCommitPrecondition((t) => t.epochs !== undefined);
  h.start();
  assert.deepEqual(kinds(h).slice(0, 5), [
    "load-boot",
    "startup-check",
    "commit",
    "load-boot",
    "startup-check",
  ]);
  assert.equal(epochRecords(h).filter((r) => r.status === "current").length, 1);
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-010, FR-116: a replaced secret gets a secret-lost epoch before any response", () => {
  const h = new Harness();
  h.store.replaceSecret();
  assert.equal(h.store.loadBoot().secretStatus, "replaced");
  h.start();
  const epoch = current(h);
  assert.notEqual(epoch, E1);
  const [only, ...rest] = commits(h);
  assert.deepEqual(rest, [], "one transaction");
  assert.equal(only?.meta?.secretReplaced, true);
  assert.equal(only?.meta?.secretGeneration, 2);
  assert.equal(only?.meta?.evidenceAcceptPending, false, "no accept for a secret alone");
  assert.equal(only?.meta?.devicesSuspendedSince, null, "a lost secret suspends no token");
  assert.ok(!kinds(h).includes("accept-journal"));
  assert.equal(epochRecords(h).find((r) => r.epoch === epoch)?.cause, "secret-lost");
  assert.equal(h.store.loadBoot().secretStatus, "current");
  assert.deepEqual(h.state.phase, { kind: "serving", epoch, vaultIds: [VAULT] });
});

test("FR-010: once the replacement is recorded, a restart assigns no further epoch", () => {
  const h = new Harness();
  h.store.replaceSecret();
  h.start();
  const epoch = current(h);
  const mark = h.effects.length;
  h.restart();
  assert.equal(current(h), epoch);
  assert.deepEqual(commits(h, mark), []);
});

test("FR-010: a crash before the secret-lost epoch commits still finds the secret replaced", () => {
  const h = new Harness();
  h.store.replaceSecret();
  h.before("commit", () => {
    throw new Crash();
  });
  assert.throws(() => h.start(), Crash);
  assert.equal(h.store.loadBoot().secretStatus, "replaced");
  h.restart();
  assert.equal(h.store.loadBoot().secretStatus, "current");
  assert.equal(epochRecords(h).filter((r) => r.cause === "secret-lost").length, 1);
});

test("section 4.3 step 2a: a replaced secret and a journal behind share one transaction", () => {
  const h = new Harness();
  h.store.replaceSecret();
  restoredOlder(h);
  h.start();
  const epochCommits = commits(h).filter((t) => t.epochs !== undefined);
  assert.equal(epochCommits.length, 1);
  const meta = epochCommits[0]?.meta;
  assert.equal(meta?.secretReplaced, true);
  assert.equal(meta?.secretGeneration, 2);
  assert.equal(meta?.evidenceAcceptPending, true);
  assert.equal(meta?.devicesSuspendedSince, current(h));
  assert.equal(epochRecords(h).filter((r) => r.status === "current").length, 1);
  assert.equal(h.store.loadBoot().secretStatus, "current");
});

test("FR-010, FR-080: a replaced secret under a hold still gets its epoch before the held answer", () => {
  const h = new Harness();
  h.store.replaceSecret();
  h.evidence.reportProblem("wrong-volume");
  h.start();
  const epoch = current(h);
  assert.notEqual(epoch, E1);
  assert.deepEqual(kinds(h), ["load-boot", "startup-check", "commit"], "no plain-file write");
  assert.deepEqual(h.state.phase, { kind: "held", epoch, reason: "wrong-volume" });
  const a = h.device();
  const answer = a.send(a.pullBody()) as Rejection;
  assert.equal(answer.code, "sync-unavailable");
  assert.equal(answer.epoch, epoch);
});

test("FR-116: a new epoch is drawn again until no record names it", () => {
  const h = new Harness();
  restoredOlder(h);
  // Both harnesses draw the same random bytes, so the second would draw the first one's epoch.
  h.start();
  const epoch = current(h);
  const before = new Harness();
  restoredOlder(before);
  before.store.commit({
    vault: VAULT,
    expect: { head: toSeq(0n), files: [] },
    epochs: [
      {
        epoch,
        status: "earlier",
        origin: "recorded-from-request",
        cause: "first-start",
        createdAt: 1 as never,
      },
    ],
  });
  before.start();
  assert.notEqual(current(before), epoch, "an epoch on record is never assigned again");
  assert.ok(isEpochId(current(before)));
});

test("FR-078, FR-084: a rebuild that crashed before its accept is finished with no second epoch", () => {
  const h = new Harness().start();
  beginRebuildJournal(h.store, h.evidence);
  h.restart();
  assert.equal(h.state.phase.kind, "held");
  const epoch = finishRebuildJournal(h.store, h.evidence, { stopAfter: "epoch-committed" });
  assert.equal(h.store.loadBoot().meta.evidenceAcceptPending, true);
  const mark = h.effects.length;
  h.restart();
  assert.deepEqual(kinds(h, mark).slice(0, 4), [
    "load-boot",
    "accept-journal",
    "commit",
    "startup-check",
  ]);
  assert.equal(current(h), epoch, "the rebuild's epoch is kept");
  assert.ok(
    commits(h, mark).every((t) => t.epochs === undefined),
    "no epoch is assigned",
  );
  assert.equal(epochRecords(h).filter((r) => r.status === "current").length, 1);
  assert.equal(h.store.loadBoot().meta.evidenceAcceptPending, false);
  assert.deepEqual(h.state.phase, { kind: "serving", epoch, vaultIds: [VAULT] });
});
