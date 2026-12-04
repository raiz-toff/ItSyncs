/**
 * Decision AT with FR-125 (seed 2469, device A). As in `ghost-torn-copy-moved-on.test.ts`, the copy
 * of content found over G's started write carries the user's own file. Here the user saves that file
 * again and renames it, from Q to T, while the copy is still only queued. The device queues the file
 * at T as a create behind the copy, and both go out together. The duplicate is accepted.
 *
 * Still reported: the same create with no user move, one at a path the user did not move the file
 * to, and one queued before the copy was.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { B, C2, C3, C4, file, op, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const K = file("K");
const N = file("N");
const Q = path("notes/new.md");
const T = path("notes/moved.md");
const ELSEWHERE = path("notes/elsewhere.md");
const COPY = path("notes/new-RK.md");
const RG = rev("RG");

interface Options {
  readonly moved?: boolean;
  readonly createAt?: typeof T;
  readonly createFirst?: boolean;
}

function shape(options: Options = {}): World {
  const { moved = true, createAt = T, createFirst = false } = options;
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  w.ledger.recordDelivery({ device: B, file: G, revision: RG, path: Q });
  w.ledger.recordDeviceCrash({ device: B });
  w.ledger.recordUserSave({
    device: B,
    path: Q,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordDeviceRestart(B);
  w.ledger.recordVaultRead({ device: B, path: Q, contentHash: C3 });
  const queueCopy = () =>
    w.ledger.recordEditRecorded({
      device: B,
      operationId: op("OC"),
      contentHash: C3,
      target: { file: G },
    });
  if (!createFirst) queueCopy();
  w.ledger.recordUserSave({
    device: B,
    path: Q,
    contentHash: C4,
    derivedFromHash: C3,
    priorLocalHash: C3,
  });
  if (moved) {
    w.ledger.recordUserMove({ device: B, fromPath: Q, toPath: T, leavesSyncedSet: false });
  }
  w.ledger.recordVaultRead({ device: B, path: moved ? T : Q, contentHash: C4 });
  w.ledger.recordEditRecorded({
    device: B,
    operationId: op("ON"),
    contentHash: C4,
    target: { path: createAt },
  });
  if (createFirst) queueCopy();
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: RG,
    contentHash: C3,
  });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("ON"),
    kind: "create",
    file: null,
    path: createAt,
    base: null,
    contentHash: C4,
  });
  w.commit({ op: "OC", rev: "RK", kind: "conflict-copy", hash: C3, file: K, path: COPY });
  w.commit({ op: "ON", rev: "RN", kind: "create", hash: C4, file: N, path: createAt });
  return w;
}

const explained = (w: World) => w.ledger.identity.explanationOf(rev("RN")) !== null;

test("the create at the path the user moved the file to, queued behind the copy, is explained", () => {
  const w = shape();
  assert.deepEqual(
    w.ledger.identity.findings.map((f) => f.clause),
    [],
  );
  assert.ok(explained(w));
  const copied = w.ledger.identity.linkOf(K);
  assert.ok(copied !== null && w.ledger.identity.familyOf(copied).has(N));
});

test("still reported: the user never moved the file", () => {
  assert.equal(explained(shape({ moved: false, createAt: Q })), false);
});

test("still reported: the create is at a path the user did not move the file to", () => {
  assert.equal(explained(shape({ createAt: ELSEWHERE })), false);
});

test("still reported: the create was queued before the copy was", () => {
  assert.equal(explained(shape({ createFirst: true })), false);
});
