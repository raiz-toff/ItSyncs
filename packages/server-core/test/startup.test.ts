import assert from "node:assert/strict";
import { test } from "node:test";
import {
  INT63_MAX,
  type LineageId,
  type Rejection,
  type Seq,
  type SequencedRequest,
  toCounter,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { genesis } from "#src/journal/chain.js";
import { genesisPosition, signEpoch, signLineage, signPosition } from "#src/journal/positions.js";
import { GAP_MAX, GAP_MIN } from "#src/journal/sequence.js";
import { Harness } from "./support/harness.js";
import { createOp, E1, opId, PORT, REPORT, VAULT, wire } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const OTHER = "vault-2";
const LINEAGE_C = "BwcHBwcHBwcHBwcHBwcHBw" as LineageId;

function kindsSince(h: Harness, mark: number): string[] {
  return h.effects.slice(mark).map((e) => e.kind);
}

/** Opens a second vault with its own device, so one vault's closure can be seen not to spread. */
function openOther(h: Harness): void {
  h.store.commit({
    vault: OTHER,
    expect: { head: toSeq(0n), files: [] },
    vaultUpdate: {
      nextSeq: toSeq(1n),
      head: toSeq(0n),
      headCheck: genesis(OTHER),
      entryCount: toSafeCount(0),
    },
    position: genesisPosition(OTHER),
  });
  h.store.commit({
    vault: OTHER,
    expect: { head: toSeq(0n), files: [] },
    device: {
      deviceId: "device-c",
      vaultId: OTHER,
      currentLineage: LINEAGE_C,
      lastCounter: null,
      lastRequestDigest: null,
      lastDeclaredCursor: null,
      reconcileOpen: false,
      cursorAdvancedAt: null,
      lastAckAt: null,
      report: null,
      lastContactAt: null,
      lastRejection: null,
      flags: [],
    },
    lineages: [{ lineage: LINEAGE_C, deviceId: "device-c", epoch: E1, status: "current" }],
  });
}

let counter = 1n;
function pullOther(h: Harness) {
  const to = { vault: OTHER, device: "device-c" };
  counter++;
  const body = wire({
    version: 1,
    kind: "pull",
    vault: OTHER,
    epoch: signEpoch(PORT, to, E1),
    nonce: { lineage: signLineage(PORT, to, LINEAGE_C, E1), counter: toCounter(counter) },
    cursor: signPosition(PORT, to, E1, toSeq(0n), genesis(OTHER)),
    seen: null,
    report: REPORT,
    memberOffset: null,
    pageSize: null,
  } as SequencedRequest);
  const responses = h.request(body, h.auth.tokenFor("device-c", OTHER));
  assert.equal(responses.length, 1);
  return responses[0];
}

test("section 4.3: load-boot, the storage check, pending plain files, the gap, the disk check, then serving", () => {
  const h = new Harness();
  h.step({ kind: "start" });
  const a = h.device();
  h.step({ kind: "request", connection: "early", token: a.token, body: a.pullBody() });
  assert.equal(h.state.write.waiting.length, 1, "a request during startup waits");
  h.pump();
  const kinds = kindsSince(h, 0);
  assert.deepEqual(kinds.slice(0, 6), [
    "load-boot",
    "startup-check",
    "read-pending",
    "commit",
    "disk-check",
    "read-op-facts",
  ]);
  assert.equal(kinds[6], "authenticate", "requests are accepted only after startup");
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-027: a change left pending by a crash is finished before sync resumes", () => {
  const h = new Harness().start();
  const a = h.device();
  h.store.failPlainFile("io", { path: "a.md" as VaultPath });
  a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]);
  assert.equal(h.store.readPending(VAULT).length, 1);
  h.restart();
  assert.deepEqual(h.store.readPending(VAULT), []);
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("one"));
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-135: a step that fails at startup closes only its vault, until the timer finishes it", () => {
  const h = new Harness().start();
  openOther(h);
  const a = h.device();
  h.store.failPlainFile("io", { path: "a.md" as VaultPath });
  a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]);
  // The restarted store fails the step again at startup.
  h.before("apply-plain-file", () => h.store.failPlainFile("io", { path: "a.md" as VaultPath }));
  h.restart();
  assert.equal(h.state.phase.kind, "serving");
  assert.deepEqual(h.alerts().at(-1), {
    kind: "plain-file-failure",
    vault: VAULT,
    path: "a.md",
    cause: "pending-at-startup",
  });
  const closed = a.send(a.pullBody()) as Rejection;
  assert.equal(closed.code, "sync-unavailable");
  assert.equal(closed.reason, "plain-file-pending");
  assert.equal(pullOther(h)?.kind, "pull-page", "the other vault keeps serving");
  assert.ok(h.timers.some((t) => t.purpose === "plain-file-retry"));
  h.step({ kind: "timer", purpose: "plain-file-retry" });
  h.pump();
  assert.equal(a.pull().kind, "pull-page", "the vault opens once its change is applied");
});

test("FR-135: a step that finds its file changed on disk does not keep the vault closed", () => {
  const h = new Harness().start();
  const a = h.device();
  h.store.failPlainFile("disk-changed", { path: "a.md" as VaultPath });
  a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]);
  h.before("apply-plain-file", () =>
    h.store.failPlainFile("disk-changed", { path: "a.md" as VaultPath }),
  );
  h.restart();
  assert.deepEqual(h.alerts().at(-1), {
    kind: "plain-file-failure",
    vault: VAULT,
    path: "a.md",
    cause: "disk-changed",
  });
  assert.equal(h.store.readPending(VAULT).length, 1, "still pending, for the disk check to decide");
  assert.equal(a.pull().kind, "pull-page");
});

test("FR-115: each start commits nextSeq moved forward by a gap from 2^32 to 2^33", () => {
  const h = new Harness().start();
  const before = h.store.loadBoot().vaults[0];
  assert.ok(before !== undefined);
  h.restart();
  const after = h.store.loadBoot().vaults[0];
  assert.ok(after !== undefined);
  const gap = after.nextSeq - before.nextSeq;
  assert.ok(gap >= GAP_MIN && gap <= GAP_MAX, `${gap}`);
  assert.equal(after.head, before.head, "the head is unchanged");
  const a = h.device();
  const result = a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results[0];
  assert.equal(result?.position?.seq, after.nextSeq, "the first sequence after the start uses it");
});

test("N6: a start whose gap would pass the largest sequence holds sync and alerts", () => {
  const h = new Harness();
  const vault = h.store.loadBoot().vaults[0];
  assert.ok(vault !== undefined);
  h.store.commit({
    vault: VAULT,
    expect: { head: vault.head, files: [] },
    vaultUpdate: { ...vault, nextSeq: (INT63_MAX - 5n) as Seq },
  });
  h.start();
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "sequence-exhausted" });
  assert.deepEqual(h.alerts(), [{ kind: "sequence-exhausted", vault: VAULT }]);
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "sequence-exhausted");
  const a = h.device();
  const answer = a.send(a.pullBody()) as Rejection;
  assert.equal(answer.reason, "sequence-exhausted");
});

test("section 4.3: starting under a hold writes no plain file and assigns no gap", () => {
  const h = new Harness();
  h.evidence.reportProblem("wrong-volume");
  h.start();
  assert.equal(h.state.phase.kind, "held");
  const kinds = kindsSince(h, 0);
  assert.deepEqual(kinds, ["load-boot", "startup-check"]);
});
