/**
 * INV-7, decision AW with decision F (seed 96 at full length; checker audit F1 finding 2 left it
 * open). Device A was down when the user saved a file at notes/b.md and moved it to daily/a.md. The
 * restart judged that move unobserved: the ledger put a stand-in in the save's place in the moved
 * file, the same bytes under the save's duty root. Device D, a `device-clone` of A, inherited that
 * local file as a copy of the stand-in, and its reconcile offer of those bytes was committed and
 * validly acknowledged as a new file at daily/a.md. One realization on the server discharges the
 * duty for both devices (decision AW), so the save is not lost, though the clone copied the save's
 * stand-in rather than the save itself.
 *
 * Near misses, on the same ledger: before D's acknowledgement the save was not acknowledged at all,
 * and D's acknowledgement discharges no version of A under another duty root, whatever its bytes:
 * the file the user started at notes/b.md, and the user's later save over the moved file. The audit
 * tests of 78832d4 (no clone) are unchanged.
 *
 * The ledger is built by hand, so a change to the trace of any seed leaves it as it is.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { acknowledgedAfter } from "#src/invariants/shared.js";
import { runSeedReport } from "#src/run-seed.js";
import { A, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const I = file("I");
const Q = path("notes/b.md");
const MOVED = path("daily/a.md");
const OFFER = "OD";

function save(w: World, at: VaultPath, hash: ContentHash, prior: ContentHash | null): UserSave {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
  const made = w.ledger.log.saves.at(-1);
  assert.ok(made !== undefined && made.device === A && made.path === at);
  return made;
}

/**
 * A is down while the user saves C2 at Q, moves the file to MOVED and starts another file of the
 * same bytes at Q; the restart judges the move unobserved. The harness copies A onto D, and the
 * user saves C3 and then C2 again over A's moved file before D's offer is acknowledged.
 */
function world() {
  const w = new World();
  const moved = save(w, Q, C2, null);
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: MOVED, leavesSyncedSet: false });
  const started = save(w, Q, C2, null);
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  const standIn = w.ledger.identity.occupant(A, MOVED);

  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(A, D, []);
  w.ledger.recordSeedFile({ device: D, path: MOVED, contentHash: C2 });
  const copy = w.ledger.identity.occupant(D, MOVED);
  const over = save(w, MOVED, C3, C2);
  const later = save(w, MOVED, C2, C3);

  w.ledger.recordVaultRead({ device: D, path: MOVED, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: D,
    operationId: op(OFFER),
    kind: "reconcile-offer",
    file: null,
    path: MOVED,
    base: null,
    contentHash: C2,
  });
  const revision = rev("R-OD");
  w.commit({ op: OFFER, rev: revision, kind: "create", hash: C2, file: I, path: MOVED });
  w.decide(D, OFFER, "reconcile-offer", "committed", {
    hash: C2,
    revisions: [revision],
    file: I,
    path: MOVED,
  });
  w.acknowledge(D, OFFER, "committed", revision, C2);
  const ackAt = w.ledger.log.acknowledgements.find((a) => a.device === D)?.at;
  assert.ok(ackAt !== undefined, "D's offer was acknowledged");
  return { ledger: w.ledger, moved, started, standIn, copy, over, later, ackAt };
}

describe("INV-7: a clone's acknowledged copy of a version's stand-in discharges the version", () => {
  test("the fixture: D's operation carried its copy of the stand-in, which owes the save's duty", () => {
    const { ledger, moved, standIn, copy } = world();
    const { identity } = ledger;
    assert.ok(standIn !== null && copy !== null);
    assert.notEqual(standIn.version, moved.version);
    assert.ok(!ledger.log.saves.some((s) => s.version === standIn.version), "not a save");
    assert.equal(identity.dutyRoot(standIn.version), identity.dutyRoot(moved.version));
    assert.equal(identity.inheritedFrom(copy.version), standIn.version);
    assert.equal(ledger.sentOperation(op(OFFER))?.provenance?.version, copy.version);
  });

  test("the save is discharged by D's acknowledgement of its stand-in's clone copy", () => {
    const { ledger, moved } = world();
    assert.equal(acknowledgedAfter(ledger, moved), true);
  });

  test("near miss: before D's acknowledgement, the save is not acknowledged", () => {
    const { ledger, moved, ackAt } = world();
    assert.equal(acknowledgedAfter(ledger, moved, ackAt), false);
    assert.equal(acknowledgedAfter(ledger, moved, ackAt + 1), true);
  });

  test("near miss: D's acknowledgement discharges no version of A under another duty root", () => {
    const { ledger, moved, started, over, later, ackAt } = world();
    const { identity } = ledger;
    for (const [name, other] of Object.entries({ started, over, later })) {
      assert.notEqual(identity.dutyRoot(other.version), identity.dutyRoot(moved.version), name);
      assert.equal(acknowledgedAfter(ledger, other, ackAt), false, name);
      assert.equal(acknowledgedAfter(ledger, other), false, name);
    }
    assert.equal(acknowledgedAfter(ledger, moved), true);
  });

  test("seed 96 (recovery) at full length passes", () => {
    const { result } = runSeedReport({ seed: 96, profile: "recovery" });
    assert.deepEqual(
      result.violations.map((v) => v.message),
      [],
    );
  });
});
