/**
 * Decisions AA and F2 (seed 4131, mixed, device B). The user deletes F at P while the device's own
 * rule excludes P, so the device records no delete and reports F missing at P (decision AC). The
 * user then moves another synced file G onto P, also under the rule. The rule ends and the device
 * durably queues G's local file as a new file at P, then crashes. The crash judged the delete and
 * the move as never taken in and folded G's file into F, so F counted as standing at P. The device
 * took the file up as a new one: F stays missing. Near misses: no create queued there, a create
 * queued before the move, and F not reported missing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, F, file, op, P, path, World } from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const G = file("G");

interface Shape {
  readonly createAt?: typeof Q | null;
  readonly early?: boolean;
  readonly missing?: boolean;
}

function shape({ createAt = P, early = false, missing = true }: Shape = {}): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: Q });
  w.ledger.recordSeedFile({ device: A, path: Q, contentHash: C3 });
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  if (missing) w.ledger.noteMissingItem(A, F, P);
  const create = (): void => {
    const at = early ? Q : P;
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: C2,
      derivedFromHash: C3,
      priorLocalHash: C3,
    });
    w.ledger.recordVaultRead({ device: A, path: at, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: createAt === null ? { file: G } : { path: createAt },
    });
  };
  if (early) create();
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: true });
  if (!early) create();
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  return w;
}

const linked = (w: World): boolean =>
  w.ledger.identity.occupant(A, P)?.logical === w.ledger.identity.linkOf(F);

test("seed 4131: a file queued as a new one where a reported missing file was is not that file", () => {
  const w = shape();
  assert.equal(linked(w), false);
  assert.equal(w.ledger.identity.pathOf(w.ledger.identity.linkOf(F) as never, A), null);
});

test("near miss: with no create queued there the moved file continues the missing one", () => {
  assert.equal(linked(shape({ createAt: null })), true);
});

test("near miss: a create queued at another path", () => {
  assert.equal(linked(shape({ createAt: path("notes/else.md") })), true);
});

test("near miss: a create queued before the move", () => {
  assert.equal(linked(shape({ early: true })), true);
});

test("near miss: the device does not report the deleted file missing there", () => {
  assert.equal(linked(shape({ missing: false })), true);
});
