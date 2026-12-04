/**
 * Rule 2a (FR-049, FR-054; seed 461, device C): two held files each wait at their own path for the
 * path the other one stands at. Both have acknowledged bytes and nothing else is in the way, so they
 * change paths through a temporary path, as the members of a pulled folder move do, and each is then
 * fetched where the server holds it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding, BlockedItem, QueueItem } from "@obsidockd/protocol";
import {
  binding,
  C1,
  C2,
  C3,
  C9,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const X = fileId("X");
const Y = fileId("Y");
const Z = fileId("Z");
const PX = path("notes/x.md");
const PY = path("todo.md");
const PZ = path("daily/z.md");

type Id = typeof X;
type At = typeof PX;

function waits(file: Id, at: At, hash: string, fields: Partial<Binding> = {}): Binding {
  return binding({
    fileId: file,
    path: at,
    base: rev(`R-${file}`),
    baseHash: hashOf(hash),
    heldContentSeq: seq(50),
    appliedSeq: seq(90),
    needsCurrent: true,
    ...fields,
  });
}

function item(file: Id, at: At, target: At, fields: Partial<BlockedItem> = {}): BlockedItem {
  return {
    path: at,
    reason: "local-obstacle",
    fileId: file,
    operationId: null,
    contentHash: null,
    targetPath: target,
    ...fields,
  };
}

/** X and Y, held, wait for each other's path. `change` alters the store before the device starts. */
function swapRig(change: (rig: Rig) => void = () => {}): Rig {
  const rig = new Rig();
  rig.seed([waits(X, PX, C1), waits(Y, PY, C2)]);
  rig.vault.seedFile(PX, text(C1));
  rig.vault.seedFile(PY, text(C2));
  rig.store.commit({ putBlocked: [item(X, PX, PY), item(Y, PY, PX)] });
  rig.respondTransfer = (request) => {
    const source = request.kind === "download" ? request.source : null;
    const asked = source !== null && "file" in source ? source.file : null;
    const of = (file: Id, at: At, content: string) =>
      serveContents(new Map(), { revision: rev(`S-${file}`), path: at, content })(request);
    return asked === Y ? of(Y, PX, C9) : of(X, PY, C3);
  };
  change(rig);
  return rig;
}

function settle(rig: Rig): void {
  rig.boot();
  for (let guard = 0; guard < 10; guard++) {
    rig.run();
    rig.answerPulls(pos(100));
    rig.deliverEvents();
  }
}

const moved = (rig: Rig): boolean =>
  rig.emitted.some(
    (e) =>
      e.kind === "device-commit" &&
      (e.transaction.putIntents ?? []).some((i) => i.action === "group-move"),
  );

test("rule 2a (seed 461): two held files that wait for each other's path change paths, and each is fetched there", () => {
  const rig = swapRig();
  settle(rig);
  assert.equal(rig.bindingOf(X)?.path, PY);
  assert.equal(rig.bindingOf(Y)?.path, PX);
  assert.equal(rig.read(PY), C3, "X's current content");
  assert.equal(rig.read(PX), C9, "Y's current content");
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.deepEqual(rig.snapshot().intents, []);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(rig.queue(), [], "the moves are the device's own: nothing is sent");
});

test("a cycle of three files changes paths the same way", () => {
  const rig = swapRig((r) => {
    r.seed([waits(Z, PZ, "zed")]);
    r.vault.seedFile(PZ, text("zed"));
    r.store.commit({
      putBindings: [waits(X, PX, C1), waits(Y, PY, C2)],
      removeBlocked: r.snapshot().blocked.map((b) => [b.fileId, b.path] as never),
    });
    r.store.commit({
      putBlocked: [item(X, PX, PY), item(Y, PY, PZ), item(Z, PZ, PX)],
    });
    r.respondTransfer = () => null as never;
  });
  rig.boot();
  rig.run((e) => e.kind === "transfer");
  for (let guard = 0; guard < 6; guard++) {
    rig.answerPulls(pos(100));
    if (rig.open === null) rig.run((e) => e.kind === "transfer");
  }
  assert.equal(rig.read(PY), C1);
  assert.equal(rig.read(PZ), C2);
  assert.equal(rig.read(PX), "zed");
});

test("a crash between the steps resumes the change, and no file is lost", () => {
  const rig = swapRig();
  let steps = 0;
  rig.boot((e) => e.kind === "vault-apply" && ++steps === 2);
  rig.answerPulls(pos(100));
  for (let guard = 0; guard < 6 && steps < 2; guard++) {
    rig.run((e) => e.kind === "vault-apply" && ++steps === 2);
    if (rig.open === null) rig.answerPulls(pos(100));
  }
  rig.crash();
  settle(rig);
  assert.equal(rig.read(PY), C3);
  assert.equal(rig.read(PX), C9);
  assert.deepEqual(rig.queue(), []);
});

test("near miss: a local edit that is not recorded yet is kept and recorded, and nothing is lost", () => {
  const rig = swapRig((r) => r.vault.seedFile(PX, text("edited")));
  settle(rig);
  const queued = rig.queue().map((q) => q.contentHash);
  assert.ok(queued.includes(hashOf("edited")));
  assert.ok([PX, PY].some((at) => rig.read(at) === "edited"));
});

const edit: QueueItem = {
  operationId: "edit-1" as QueueItem["operationId"],
  position: 0 as never,
  kind: "edit",
  status: "deferred",
  target: { kind: "file", file: X },
  base: rev("R-X"),
  contentHash: hashOf(C1),
  contentSize: text(C1).length as never,
  deviceVersionHash: null,
  deviceVersionSize: null,
  derivedFromHash: null,
  derivedFromPath: null,
  staleRounds: 0 as never,
  movedOutOfSyncedSet: false,
  fromQueuedOperation: false,
};

const near: [string, (rig: Rig) => void][] = [
  [
    "a file of the cycle has unsent content",
    (r) => {
      r.store.stage(hashOf(C1), text(C1));
      r.store.commit({ putQueue: [edit] });
    },
  ],
  [
    "a file of the cycle is missing",
    (r) => {
      r.vault.evict(PX);
      r.store.commit({ putMissing: [{ fileId: X, path: PX, holdId: null }] });
    },
  ],
  [
    "the server refused a file's path (FR-044)",
    (r) => r.store.commit({ putBlocked: [item(X, PX, PY, { operationId: "op" as never })] }),
  ],
  [
    "a third file the device holds stands at one of the paths",
    (r) => r.store.commit({ putBindings: [waits(Z, PY, C2, { needsCurrent: false })] }),
  ],
  [
    "one of the files waits for a path outside the cycle",
    (r) => {
      r.store.commit({
        putBindings: [waits(Z, PZ, "zed", { needsCurrent: false })],
        putBlocked: [item(Y, PY, PZ)],
      });
      r.vault.seedFile(PZ, text("zed"));
    },
  ],
];

for (const [name, change] of near) {
  test(`near miss: ${name}, so nothing moves`, () => {
    const rig = swapRig(change);
    rig.boot();
    for (let guard = 0; guard < 10; guard++) {
      rig.run();
      if (rig.state.awaiting?.kind === "push") {
        const results = rig
          .lastOps()
          .map((op) => ({ operationId: op.operationId, outcome: "retry-later" as const }));
        rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(100)) });
      } else rig.answerPulls(pos(100));
    }
    assert.equal(rig.open, null);
    assert.equal(rig.state.awaiting, null, "the device had every chance to act");
    assert.equal(moved(rig), false);
  });
}
