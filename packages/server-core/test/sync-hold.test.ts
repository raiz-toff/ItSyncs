/**
 * Sync holds (FR-080, FR-131): durable, no sequence while held, `sync-unavailable` naming the
 * reason, the lane rules while held, and startup steps 2 to 5 before any hold is left.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Rejection,
  type RevisionId,
  type SequencedRequest,
  toSeq,
  toServerTimeMs,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { ServerEffect } from "#src/effects.js";
import { genesis } from "#src/journal/chain.js";
import { type LaneInput, leaveHeld, type ServerInput } from "#src/machine.js";
import type { SyncHoldReason } from "#src/ports/index.js";
import {
  answersOnly,
  beginHold,
  HELD_OWNER_ACTIONS,
  heldMeta,
  heldRule,
  holdAlert,
  syncHold,
} from "#src/sync-hold.js";
import { Harness } from "./support/harness.js";
import { begin, createOp, E1, opId, VAULT, wire } from "./support/requests.js";

const REASONS: readonly SyncHoldReason[] = [
  "restore-suspected",
  "wrong-volume",
  "journal-unusable",
  "rebuild-running",
  "sequence-exhausted",
];

function kinds(h: Harness, from = 0): string[] {
  return h.effects.slice(from).map((e) => e.kind);
}

/** Device A's pull carries a cursor ahead of the head, so check 4b begins the hold. */
function suspectRestore(h: Harness): void {
  const a = h.device();
  a.cursor = a.sign.position(50n, genesis(VAULT));
  const answer = a.send(a.pullBody()) as Rejection;
  assert.equal(answer.code, "cursor-outside-history");
}

/** Commits a hold as a lane input would have before a crash. */
function seedHold(h: Harness, reason: SyncHoldReason): void {
  const meta = h.store.loadBoot().meta;
  const result = h.store.commit({
    vault: VAULT,
    expect: { head: toSeq(0n), files: [] },
    meta: heldMeta(meta, syncHold(reason, { nowMs: toServerTimeMs(5) })),
  });
  assert.equal(typeof result, "object");
}

function clearHold(h: Harness): void {
  const meta = h.store.loadBoot().meta;
  h.store.commit({
    vault: VAULT,
    expect: { head: h.store.loadBoot().vaults[0]?.head ?? toSeq(0n), files: [] },
    meta: { ...meta, syncHold: null },
  });
}

function refusal(h: Harness, correlation: string): string | null {
  const message = h.sent.find((m) => m.to === "initiator" && m.correlation === correlation);
  if (message?.to !== "initiator") return null;
  return message.result.kind === "refused" ? message.result.reason : message.result.kind;
}

test("FR-080, SP-164: a hold that began while serving survives a restart", () => {
  const h = new Harness().start();
  suspectRestore(h);
  const mark = h.effects.length;
  h.restart();
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "restore-suspected" });
  assert.deepEqual(kinds(h, mark), ["load-boot", "startup-check"], "no plain-file write or gap");
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "restore-suspected");
});

test("FR-080: the hold is committed before the rejection that reports it is sent", () => {
  const h = new Harness().start();
  const mark = h.effects.length;
  suspectRestore(h);
  const after = kinds(h, mark);
  const commit = after.indexOf("commit");
  assert.ok(commit >= 0 && commit < after.indexOf("alert"));
  assert.ok(after.indexOf("alert") < after.lastIndexOf("send"));
});

for (const reason of REASONS) {
  test(`FR-080: while held with ${reason}, sync requests are sync-unavailable naming it`, () => {
    const h = new Harness();
    seedHold(h, reason);
    // A durable wrong-volume hold lasts while the storage check still reports it (FR-131).
    if (reason === "wrong-volume") h.evidence.reportProblem(reason);
    h.start();
    assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason });
    const a = h.device();
    const answer = a.send(a.pullBody()) as Rejection;
    assert.equal(answer.code, "sync-unavailable");
    assert.equal(answer.reason, reason);
    assert.equal(answer.epoch, E1);
  });
}

test("FR-080, SP-163: while held no sequence is assigned to a push or a cold-start begin", () => {
  const h = new Harness().start();
  suspectRestore(h);
  const before = h.store.mutationCounters();
  const head = h.store.loadBoot().vaults[0]?.head;
  const b = h.device("device-b");
  const pushed = b.send(b.pushBody([createOp(opId(1), "a.md", h.hold(utf8Encode("x")), 1)]));
  assert.equal((pushed as Rejection).code, "sync-unavailable");
  assert.equal((pushed as Rejection).reason, "restore-suspected");
  b.counter++;
  const begun = h.request(wire(begin(b.sign, { counter: b.counter }) as SequencedRequest), b.token);
  assert.equal((begun[0] as Rejection).code, "sync-unavailable");
  assert.equal(h.store.loadBoot().vaults[0]?.head, head);
  const after = h.store.mutationCounters();
  assert.equal(after.journal, before.journal);
  assert.equal(after.nonces, before.nonces, "nothing about the request is recorded");
});

test("section 4.3: while held only confirm restore, adopt a volume and confirm device list run", () => {
  const h = new Harness().start();
  suspectRestore(h);
  const mark = h.effects.length;
  const inputs: ServerInput[] = [
    {
      kind: "owner-action",
      correlation: "accept",
      action: { action: "accept-hold", vault: VAULT, target: "x" },
    },
    {
      kind: "owner-action",
      correlation: "restore-file",
      action: { action: "restore-file", vault: VAULT, target: "x" },
    },
    {
      kind: "server-origin-change",
      correlation: "web",
      change: {
        origin: "web",
        action: "edit",
        vault: VAULT,
        path: "a.md" as VaultPath,
        base: "r" as RevisionId,
      },
    },
    {
      kind: "server-origin-change",
      correlation: "disk",
      change: { origin: "disk-watcher", vault: VAULT, path: "a.md" as VaultPath },
    },
    { kind: "timer", purpose: "retention" },
    { kind: "timer", purpose: "plain-file-retry" },
  ];
  for (const input of inputs) {
    h.step(input);
    h.pump();
  }
  assert.equal(refusal(h, "accept"), "server-held");
  assert.equal(refusal(h, "restore-file"), "server-held");
  assert.equal(refusal(h, "web"), "server-held");
  assert.equal(refusal(h, "disk"), null, "a disk change is dropped, and step 5 finds it again");
  assert.ok(
    kinds(h, mark).every((kind) => kind === "send"),
    "nothing is read, committed, retained or applied",
  );
  assert.equal(h.state.lastNote?.note, "ignored");
});

test("section 4.3: the held lane rule for every lane input kind", () => {
  const owner = (action: string): LaneInput =>
    ({
      kind: "owner-action",
      correlation: "c",
      action: { action, vault: VAULT, target: null },
    }) as LaneInput;
  for (const action of HELD_OWNER_ACTIONS) assert.equal(heldRule(owner(action)), "proceed");
  for (const action of [
    "accept-hold",
    "restore-hold",
    "decide-later",
    "restore-vault",
    "use-disk-version",
  ]) {
    assert.equal(heldRule(owner(action)), "refuse", action);
  }
  assert.equal(heldRule({ kind: "request", connection: "c", token: null, body: null }), "proceed");
  assert.equal(heldRule({ kind: "timer", purpose: "device-state" }), "proceed");
  assert.equal(heldRule({ kind: "timer", purpose: "retention" }), "drop");
  assert.equal(heldRule({ kind: "timer", purpose: "plain-file-retry" }), "drop");
  assert.equal(
    heldRule({
      kind: "server-origin-change",
      correlation: "c",
      change: { origin: "disk-watcher", vault: VAULT, path: "a.md" as VaultPath },
    }),
    "drop",
  );
  assert.equal(
    heldRule({
      kind: "server-origin-change",
      correlation: "c",
      change: {
        origin: "api",
        action: "create",
        vault: VAULT,
        path: "a.md" as VaultPath,
        base: null,
      },
    }),
    "refuse",
  );
  assert.equal(
    heldRule({ kind: "handoff", handoff: { plan: [], hold: "restore-suspected" } }),
    "answer-only",
  );
});

test("FR-080: a transfer rejection decided before the hold is answered without a second hold record", () => {
  const send = {
    kind: "send",
    message: {
      to: "initiator",
      correlation: "c",
      result: { kind: "refused", reason: "server-held" },
    },
  } as const;
  const plan = [
    ...beginHold({ vaultId: VAULT, head: toSeq(0n) }, {} as never, "restore-suspected", {
      nowMs: toServerTimeMs(1),
    }),
    send,
  ];
  assert.deepEqual(answersOnly(plan), [send]);
});

test("FR-080: a hold begins with one commit of the hold, then the owner's alert", () => {
  const h = new Harness();
  const meta = h.store.loadBoot().meta;
  const plan = beginHold({ vaultId: VAULT, head: toSeq(3n) }, meta, "sequence-exhausted", {
    nowMs: toServerTimeMs(9),
  });
  assert.deepEqual(plan, [
    {
      kind: "commit",
      transaction: {
        vault: VAULT,
        expect: { head: toSeq(3n), files: [] },
        meta: {
          ...meta,
          syncHold: { reason: "sequence-exhausted", startedAt: 9, evidenceEpochs: [] },
        },
      },
    },
    { kind: "alert", alert: { kind: "sequence-exhausted", vault: VAULT } },
  ]);
  assert.deepEqual(holdAlert("rebuild-running", VAULT), null);
  assert.deepEqual(holdAlert("wrong-volume", VAULT), { kind: "wrong-volume" });
});

test("FR-131: leaving a hold runs startup steps 2 to 5 before any request is accepted", () => {
  const h = new Harness();
  seedHold(h, "journal-unusable");
  h.start();
  clearHold(h);
  const a = h.device();
  const mark = h.effects.length;
  h.inject((state) => leaveHeld(state, []));
  h.step({ kind: "request", connection: "waiting", token: a.token, body: a.pullBody() });
  assert.equal(h.state.phase.kind, "held", "held until the steps finish");
  assert.equal(h.state.write.waiting.length, 1, "the request waits for them");
  h.pump();
  const after = kinds(h, mark);
  assert.deepEqual(after.slice(0, 5), [
    "load-boot",
    "startup-check",
    "read-pending",
    "commit",
    "disk-check",
  ]);
  assert.ok(after.indexOf("authenticate") > after.indexOf("disk-check"));
  assert.deepEqual(h.state.phase, { kind: "serving", epoch: E1, vaultIds: [VAULT] });
  const answer = h.sent.find((m) => m.to === "connection" && m.connection === "waiting");
  assert.equal(answer?.to === "connection" ? answer.response.kind : null, "pull-page");
});

test("FR-131: leaving a hold onto a journal behind the evidence assigns a new epoch first", () => {
  const h = new Harness();
  seedHold(h, "restore-suspected");
  h.start();
  h.evidence.recordServed({
    epoch: E1,
    vaults: [{ vault: VAULT, head: toSeq(5n), headCheck: genesis("elsewhere") }],
  });
  clearHold(h);
  const mark = h.effects.length;
  h.inject((state) => leaveHeld(state, []));
  h.pump();
  const after = kinds(h, mark);
  assert.deepEqual(after.slice(0, 5), [
    "load-boot",
    "startup-check",
    "commit",
    "accept-journal",
    "commit",
  ]);
  const meta = h.store.loadBoot().meta;
  assert.notEqual(meta.currentEpoch, E1);
  assert.equal(meta.devicesSuspendedSince, meta.currentEpoch);
  assert.deepEqual(h.state.phase, { kind: "serving", epoch: meta.currentEpoch, vaultIds: [VAULT] });
});

test("FR-131: a hold still on record when the steps run is entered again with no write", () => {
  const h = new Harness();
  seedHold(h, "journal-unusable");
  h.start();
  const mark = h.effects.length;
  h.inject((state) => leaveHeld(state, []));
  h.pump();
  assert.deepEqual(kinds(h, mark), ["load-boot", "startup-check"]);
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "journal-unusable" });
});

test("FR-131: leaving runs after the effects that ended the hold, and only from held", () => {
  const h = new Harness();
  seedHold(h, "journal-unusable");
  h.start();
  clearHold(h);
  const answer: ServerEffect["kind"] = "send";
  const mark = h.effects.length;
  h.inject((state) =>
    leaveHeld(state, [
      {
        kind: "send",
        message: {
          to: "initiator",
          correlation: "o",
          result: { kind: "refused", reason: "not-pending" },
        },
      },
    ]),
  );
  h.pump();
  assert.deepEqual(kinds(h, mark).slice(0, 2), [answer, "load-boot"]);
  const serving = new Harness().start();
  const state = serving.state;
  assert.equal(leaveHeld(state, []), state, "a server that is not held has no hold to leave");
});
