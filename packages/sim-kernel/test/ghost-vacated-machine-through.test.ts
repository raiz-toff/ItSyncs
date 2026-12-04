/**
 * Owner decision F, same path, when the device's own file passed through (seed 521 mixed at 103
 * actions; seeds 870, 904). Device A holds the queued create of file K at path X. While A is down
 * the user deletes K, and A restarts. The server moves another file S to X, so A moves S there,
 * and then moves it away again when the server does. The user now saves a new file Z at X while A
 * runs: A still holds K's create at that path, so it queues Z's bytes as an edit of K's create,
 * exactly as it does when S never came by. A file the device itself put at a path and itself took
 * away again changes nothing of what the user left there, so Z continues K and the edit traces.
 *
 * Decision AH (2026-11-24): when A recorded K's create absent, nothing clears that mark, so A
 * records Z as its own new file and Z is a new logical file; an edit of K's create carrying Z's
 * bytes then traces to nothing. Until AH these tests set the mark and expected the continuation
 * (decision X: a vault event at the path meant the create's file was back).
 *
 * Still reported: the same edit when the user saved over S while it stood at X, or moved another
 * file onto the path, since the user then acted on what the machine put there; and when the
 * device took K's delete in.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, C4, op, path, World } from "./invariant-fixtures.js";

const X = path("notes/x.md");
const Q = path("archive/q.md");
const R = path("daily/r.md");

function save(w: World, at: VaultPath, hash: ContentHash, prior: ContentHash | null = null) {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
}

interface Shape {
  /** How the device's own file S comes to X and leaves it; "none" is the plain case. */
  readonly through: "move" | "write-remove" | "none";
  /** The user saves over S while it stands at X. */
  readonly savedOver?: boolean;
  /** The user moves S away and another file of theirs onto X before the machine takes it away. */
  readonly userSwaps?: boolean;
  /** The device durably queued K's delete, so it took the delete in. */
  readonly deleteQueued?: boolean;
  /** The device recorded K's create absent (`QueueItem.foundAbsent`). */
  readonly markedAbsent?: boolean;
}

function shape(opts: Shape): World {
  const w = new World();
  const { ledger } = w;
  save(w, X, C2);
  ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OK"),
    contentHash: C2,
    target: { path: X },
  });
  ledger.recordLocalWrite({ device: A, path: Q, contentHash: C1 });
  ledger.recordDeviceCrash({ device: A });
  ledger.judgeUnobserved(A);
  ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  if (opts.deleteQueued) {
    ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OK")],
      kind: "delete",
    });
  }
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  if (opts.markedAbsent) ledger.noteCreateAbsent(A, op("OK"), true);
  let last: ContentHash = C1;
  if (opts.through === "move") {
    ledger.recordLocalMove({ device: A, fromPath: Q, toPath: X, contentHash: C1 });
  } else if (opts.through === "write-remove") {
    ledger.recordLocalWrite({ device: A, path: X, contentHash: C1 });
  }
  if (opts.savedOver) {
    save(w, X, C3, C1);
    last = C3;
  }
  if (opts.userSwaps) {
    ledger.recordUserMove({ device: A, fromPath: X, toPath: R, leavesSyncedSet: false });
    ledger.recordUserMove({ device: A, fromPath: R, toPath: X, leavesSyncedSet: false });
  }
  if (opts.through === "move") {
    ledger.recordLocalMove({ device: A, fromPath: X, toPath: Q, contentHash: last });
  } else if (opts.through === "write-remove") {
    ledger.recordLocalRemoval(A, X);
  }
  save(w, X, C4);
  ledger.recordVaultRead({ device: A, path: X, contentHash: C4 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C4,
    target: { queued: op("OK") },
  });
  return w;
}

function editVersion(w: World) {
  return w.ledger.log.editsRecorded.find((e) => e.operationId === op("OE"))?.version ?? null;
}

function assertContinuesK(w: World): void {
  const version = editVersion(w);
  assert.notEqual(version, null);
  const latest = w.ledger.versions(A).at(-1);
  assert.ok(latest);
  assert.equal(version?.version, latest.version);
  const created = w.ledger.log.editsRecorded.find((e) => e.operationId === op("OK"))?.version;
  assert.ok(created);
  const { identity } = w.ledger;
  assert.equal(identity.canonical(latest.logical), identity.canonical(created.logical));
}

describe("decision F: the device's own file passing through a path changes nothing of what the user left there", () => {
  test("unchanged: with no file passing through, the save at the vanished create's path continues it", () => {
    assertContinuesK(shape({ through: "none" }));
  });

  test("seed 521 shape: the device moves a server file onto the path and away again; the save continues the create", () => {
    assertContinuesK(shape({ through: "move" }));
  });

  test("the same when the device writes a server file there and removes it", () => {
    assertContinuesK(shape({ through: "write-remove" }));
  });

  test("decision AH: with the create recorded absent, the save is a new file, with or without a file passing through", () => {
    assert.equal(editVersion(shape({ through: "none", markedAbsent: true })), null);
    assert.equal(editVersion(shape({ through: "move", markedAbsent: true })), null);
    assert.equal(editVersion(shape({ through: "write-remove", markedAbsent: true })), null);
  });

  test("still separate: the user saved over the device's file while it stood there", () => {
    assert.equal(editVersion(shape({ through: "move", savedOver: true })), null);
  });

  test("still separate: the user moved the device's file away and back before the device took it away", () => {
    assert.equal(editVersion(shape({ through: "move", userSwaps: true })), null);
  });

  test("still separate: the device queued the create's delete, with or without a file passing through", () => {
    assert.equal(editVersion(shape({ through: "none", deleteQueued: true })), null);
    assert.equal(editVersion(shape({ through: "move", deleteQueued: true })), null);
    assert.equal(editVersion(shape({ through: "write-remove", deleteQueued: true })), null);
  });
});
