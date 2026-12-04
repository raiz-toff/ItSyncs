/**
 * INV-11 and a save after a harness-made disappearance (seed 581 at 226 actions; orchestrator
 * ruling of 2026-11-27: read like a save after an unobserved user removal). The harness makes a
 * synced file's local copy vanish from its path with no vault event, so the device still binds
 * the path to the file. The user then saves a brand-new file there, and the device sends it as an
 * edit of the file it binds. The change is read as derived from the content the vanished version
 * held.
 *
 * Still reported: the same edit with no disappearance, with a disappearance on another device or
 * at another path, and when the device reports the file missing at the path (decision AA: the new
 * content is a create, never an edit of the missing file).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, C4, F, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

interface Options {
  /** Where, and on which device, the harness makes F disappear; null for nowhere. */
  readonly gone?: { readonly device: DeviceId; readonly path: VaultPath } | null;
  /** The device reports F missing at P before the save. */
  readonly missing?: boolean;
}

/** F vanishes from P on A; the user saves a new file at P; A sends it as F's edit, committed. */
function world(options: Options = {}): World {
  const w = new World();
  const gone = options.gone === undefined ? { device: A, path: P } : options.gone;
  if (gone !== null) w.ledger.recordScriptedDisappearance({ ...gone, file: F });
  if (options.missing) w.ledger.noteMissingItem(A, F, P);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C2 });
  w.decide(A, "OE", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
  w.acknowledge(A, "OE", "committed", rev("R2"), C2);
  return w;
}

const inv11 = (w: World) =>
  checkInv11(w.state, w.ledger)
    .filter((f) => f.message.includes("OE"))
    .map((f) => f.clause);

describe("INV-11: a new file saved where a file disappeared, sent as that file's edit", () => {
  test("seed 581: the edit is derived from the content that disappeared", () => {
    assert.deepEqual(inv11(world()), []);
  });
});

describe("INV-11 near misses: the same edit stays reported", () => {
  test("nothing disappeared", () => {
    assert.deepEqual(inv11(world({ gone: null })), ["unknown-derivation"]);
  });

  test("the disappearance was on another device", () => {
    assert.deepEqual(inv11(world({ gone: { device: B, path: P } })), ["unknown-derivation"]);
  });

  test("the disappearance was at another path", () => {
    const gone = { device: A, path: path("archive/a.md") };
    assert.deepEqual(inv11(world({ gone })), ["unknown-derivation"]);
  });

  test("decision AA: the device reports the file missing at the path", () => {
    assert.deepEqual(inv11(world({ missing: true })), ["unknown-derivation"]);
  });
});

/**
 * Seed 1141 at 190 actions: the file saved where F disappeared left that path too while the device
 * was down, and was never sent. The user's next new file there is what the device sends as F's edit.
 */
function leftAgain(options: {
  readonly gone: boolean;
  /** B edits F meanwhile, and A's edit names B's revision, which A never held. */
  readonly editedElsewhere?: boolean;
}): World {
  const w = new World();
  const base = options.editedElsewhere ? rev("R2") : R1;
  if (options.editedElsewhere) w.edit(B, "OB", "R2", C4, R1, C1);
  const save = (contentHash: ContentHash) =>
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  if (options.gone) w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
  save(C2);
  w.ledger.recordUserMove({
    device: A,
    fromPath: P,
    toPath: path("notes/moved.md"),
    leavesSyncedSet: false,
    localHash: C2,
  });
  save(C3);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base,
    contentHash: C3,
  });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C3 });
  w.decide(A, "OE", "edit", "committed", { base, hash: C3, revisions: [rev("RE")] });
  return w;
}

describe("INV-11: the file saved where a file disappeared left the path unsent", () => {
  test("seed 1141: the next new file there is derived from the content that disappeared", () => {
    assert.deepEqual(inv11(leftAgain({ gone: true })), []);
  });

  test("near miss: nothing disappeared", () => {
    assert.notDeepEqual(inv11(leftAgain({ gone: false })), []);
  });

  test("near miss: the edit names a base holding other content", () => {
    assert.deepEqual(inv11(leftAgain({ gone: true, editedElsewhere: true })), ["base-content"]);
  });
});
