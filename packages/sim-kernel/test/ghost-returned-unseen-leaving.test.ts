/**
 * Decision F2 (FR-119): which missing file the one a startup scan found at its path returns to.
 *
 * Seed 5645 (crash-heavy, device B): F's local file disappeared from P with no vault event, a file the
 * user moved there meanwhile left again unseen, and F is reported missing at P. Files the user put
 * there while the device ran are their own (decision AA). One saved there while it was down is F's.
 * Seed 3218 (high-sequence, device A): the user had moved F to Q before it disappeared there, so what
 * F held there was saved elsewhere. Seed 5001 (mixed, device C): F and G are both reported missing at
 * P, and the file moved there is one the device had queued as a create.
 *
 * Still its own file: with no disappearance, with one at another path or on another device, when it
 * was saved while the device ran, and when the device had recorded it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, C4, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/q.md");
const NEW = path("daily/a.md");
const AWAY = path("archive/z.md");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function move(w: World, from: VaultPath, to: VaultPath): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: false });
}

function save(w: World, at: VaultPath, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function create(w: World, id: string, at: VaultPath, hash: ContentHash): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: { path: at },
  });
}

const gone = (w: World, device: DeviceId, at: VaultPath) =>
  w.ledger.recordScriptedDisappearance({ device, path: at, file: F });
const at = (w: World, where: VaultPath) => w.ledger.identity.occupant(A, where)?.logical;

describe("seed 5645: a file that disappeared and whose path others passed through", () => {
  function shape(disappeared: boolean, device: DeviceId = A): World {
    const w = new World();
    crash(w);
    if (disappeared) gone(w, device, P);
    save(w, NEW, C2);
    move(w, NEW, P);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    restart(w);
    w.ledger.noteMissingItem(A, F, P);
    // While the device runs: a new file there, recorded as a create and moved on.
    save(w, P, C3);
    create(w, "OX", P, C3);
    move(w, P, AWAY);
    w.ledger.recordPathOperationQueued({
      device: A,
      kind: "move",
      files: [],
      queued: [op("OX")],
      toPaths: [AWAY],
    });
    crash(w);
    save(w, P, C4);
    restart(w);
    return w;
  }

  test("the file saved there while the device was down returns", () => {
    const w = shape(true);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    assert.equal(at(w, P), w.ledger.identity.linkOf(F));
  });

  test("near miss: no disappearance", () => {
    const w = shape(false);
    w.ledger.noteMissingFileReturned(A, F);
    assert.notEqual(at(w, P), w.ledger.identity.linkOf(F));
  });

  test("near miss: the disappearance was on another device", () => {
    const w = shape(true, B);
    w.ledger.noteMissingFileReturned(A, F);
    assert.notEqual(at(w, P), w.ledger.identity.linkOf(F));
  });
});

describe("seed 3218: a file that disappeared where the user had moved it", () => {
  function shape({ disappearedAt = Q, running = false, recorded = false } = {}): World {
    const w = new World();
    move(w, P, Q);
    w.ledger.recordPathOperationQueued({
      device: A,
      kind: "move",
      files: [F],
      queued: [],
      toPaths: [Q],
    });
    crash(w);
    gone(w, A, disappearedAt);
    restart(w);
    w.ledger.noteMissingItem(A, F, Q);
    if (!running) crash(w);
    save(w, NEW, C2);
    if (recorded) create(w, "OX", NEW, C2);
    move(w, NEW, Q);
    if (recorded) {
      w.ledger.recordPathOperationQueued({
        device: A,
        kind: "move",
        files: [],
        queued: [op("OX")],
        toPaths: [Q],
      });
    }
    if (!running) restart(w);
    return w;
  }

  test("the file moved there while the device was down returns", () => {
    const w = shape();
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    assert.equal(at(w, Q), w.ledger.identity.linkOf(F));
  });

  for (const [name, options] of [
    ["the disappearance was at another path", { disappearedAt: AWAY }],
    ["the device ran when the file was moved there", { running: true }],
    ["the device had recorded the file and its move", { recorded: true }],
  ] as const) {
    test(`near miss: ${name}`, () => {
      const w = shape(options);
      w.ledger.noteMissingFileReturned(A, F);
      assert.notEqual(at(w, Q), w.ledger.identity.linkOf(F));
    });
  }
});

describe("seed 5001: two files missing at the path a queued create's file was moved to", () => {
  function shape(bothMissing: boolean): World {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    crash(w);
    restart(w);
    w.commit({ op: "OD", rev: "R2", kind: "move", hash: C1, path: path("archive/f.md") });
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: P });
    w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
    save(w, NEW, C2);
    create(w, "OX", NEW, C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    crash(w);
    restart(w);
    if (bothMissing) w.ledger.noteMissingItem(A, F, P);
    w.ledger.noteMissingItem(A, G, P);
    crash(w);
    move(w, NEW, P);
    restart(w);
    return w;
  }

  test("it is the one whose missing item the device ended, not the one that left last", () => {
    const w = shape(true);
    assert.notEqual(at(w, P), w.ledger.identity.linkOf(G), "not decided before the commit");
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    assert.equal(at(w, P), w.ledger.identity.linkOf(F));
  });

  test("near miss: one file alone missing there is continued at the restart, as before", () => {
    const w = shape(false);
    assert.equal(at(w, P), w.ledger.identity.linkOf(G));
  });
});
