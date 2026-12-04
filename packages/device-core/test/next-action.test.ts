/** The idle action order and the machine wiring (T108: FR-043). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NEXT_ACTION_ORDER,
  type NextActionFacts,
  type NextActionKind,
  nextAction,
} from "#src/next-action.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  entry,
  page,
  pos,
  Rig,
  serveContents,
  syncState,
  text,
} from "./harness.js";

const NO_FACTS = {
  awaitingResponse: false,
  ...(Object.fromEntries(NEXT_ACTION_ORDER.map((kind) => [kind, false])) as Record<
    NextActionKind,
    false
  >),
} as NextActionFacts;

test("the action order is the contract's", () => {
  assert.deepEqual(
    [...NEXT_ACTION_ORDER],
    [
      "resume-intent",
      "first-pull",
      "retry-push",
      "pull",
      "send-queued",
      "upload-missing",
      "resolve-stale",
      "fetch-current",
      "confirm-held",
      "send-report",
    ],
  );
});

test("with nothing to do the device is idle", () => {
  assert.deepEqual(nextAction(NO_FACTS), { kind: "idle" });
});

test("each action wins over every action after it", () => {
  NEXT_ACTION_ORDER.forEach((winner, index) => {
    assert.deepEqual(nextAction({ ...NO_FACTS, [winner]: true }), { kind: winner });
    for (const later of NEXT_ACTION_ORDER.slice(index + 1)) {
      assert.deepEqual(nextAction({ ...NO_FACTS, [winner]: true, [later]: true }), {
        kind: winner,
      });
    }
  });
});

test("FR-014: only local work runs while a response is awaited", () => {
  const busy = { ...NO_FACTS, awaitingResponse: true };
  for (const kind of NEXT_ACTION_ORDER.slice(1)) {
    assert.deepEqual(nextAction({ ...busy, [kind]: true }), { kind: "await-response" });
  }
  assert.deepEqual(nextAction({ ...busy, "resume-intent": true }), { kind: "resume-intent" });
});

test("FR-043: on start, every queued operation is retried before the pull", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.boot();
  assert.deepEqual(
    rig.sent.slice(-1).map((r) => r.kind),
    ["push"],
    "the retry goes first and nothing else is sent until it is answered",
  );
});

test("FR-120: while the first pull after a reconcile is pending, it is the first request, before any retry", () => {
  const rig = new Rig();
  rig.seed([], syncState({ firstPullPending: true }));
  rig.store.commit({
    putQueue: [
      {
        operationId: "AAAAAAAAAAAAAAAAAAAAAA" as never,
        position: 0 as never,
        kind: "create",
        status: "recorded",
        target: { kind: "path", path: A_MD },
        base: null,
        contentHash: "sha256:00" as never,
        contentSize: 1 as never,
        deviceVersionHash: null,
        deviceVersionSize: null,
        derivedFromHash: null,
        derivedFromPath: null,
        staleRounds: 0 as never,
        movedOutOfSyncedSet: false,
        fromQueuedOperation: false,
      },
    ],
  });
  rig.boot();
  assert.deepEqual(
    rig.sent.map((r) => r.kind),
    ["pull"],
  );
  rig.input({ kind: "response", response: page(rig.counter(), []) });
  assert.equal(rig.snapshot().state.firstPullPending, false, "accepted with the page");
  assert.equal(rig.lastSent().kind, "push");
});

test("a recorded intent is resumed before anything else, even while a response is awaited", () => {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map());
  rig.boot();
  // A pulled move is recorded; the device crashes before applying it.
  rig.input(
    {
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, path: B_MD, content: C1, changes: ["path"] }),
      ]),
    },
    (effect) => effect.kind === "vault-apply",
  );
  rig.crash();
  const before = rig.emitted.length;
  rig.boot();
  const kinds = rig.emitted.slice(before).map((e) => e.kind);
  assert.ok(
    kinds.indexOf("vault-apply") < kinds.indexOf("send"),
    "the intent resumes before any request",
  );
  assert.equal(rig.read(B_MD), C1);
});

test("a device that cannot reach the server sends nothing until the network or a retry returns", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  const sent = rig.sent.length;
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.input({
    kind: "hint",
    hint: { kind: "hint", vault: "v", epoch: "e" as never, head: pos(1).seq },
  });
  assert.equal(rig.sent.length, sent);
  assert.ok(rig.timers.includes("retry"), "a retry is scheduled");
  rig.input({ kind: "timer", purpose: "retry" });
  assert.equal(rig.sent.length, sent + 1);
});
