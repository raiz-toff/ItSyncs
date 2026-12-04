/**
 * INV-1, checker audit D finding 1, with FR-045, FR-066 and FR-068 (seed 686 at full length). Device
 * A runs a cold-start reconcile and knows F only from the manifest: its local file at P holds bytes
 * that are no content of F. The user deletes that local file before A offered it. A holds no base of
 * F and sends no delete; F is downloaded like any manifest file missing locally. Then the user moves
 * G onto P and the server refuses the move, so F waits for the path behind G's blocked item.
 * `deleteNeverSent` must not count that delete as one A owes F.
 *
 * The near misses stay reported: no reconcile, one that had finished, another device's, local bytes
 * that are a content of F, a save that replaced one, F's content staged since the reconcile began,
 * and a file A had offered there. The audit's demonstration test is unchanged.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { runSeedReport } from "#src/run-seed.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const G_OLD = path("notes/g-old.md");

interface Options {
  /** What happens between the save of C3 over F at P and the user's delete there. */
  readonly before: (w: World) => void;
  /** The bytes the user deletes. */
  readonly deleted?: typeof C1;
}

function shape({ before, deleted = C3 }: Options): World {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
  w.syncDevices();
  w.ledger.recordSeedFile({ device: A, path: G_OLD, contentHash: C2 });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C3,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  before(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: deleted });
  w.ledger.recordUserMove({ device: A, fromPath: G_OLD, toPath: P, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: G,
    path: P,
    base: rev("RG"),
    contentHash: null,
  });
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  const a = w.dev(A);
  a.files = [{ path: P, contentHash: C2 }];
  a.bindings = [
    { file: G, path: P, baseHash: C2 },
    { file: F, path: P, baseHash: C1, unheld: true },
  ];
  a.items.push({ kind: "blocked", path: P, file: G, contentHash: null, targetPath: null });
  return w;
}

const open = (w: World) => w.ledger.recordReconcileStarted(A);

const aboutF = (w: World) =>
  checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && /file F\b/.test(f.message),
  );

const reported = (options: Options) =>
  assertFinding(aboutF(shape(options)), "INV-1", "device:content", /file F/);

describe("INV-1: a user delete during a reconcile, before the device held the file again", () => {
  test("A owes no delete of F, which waits for the path", () => {
    assertClean(aboutF(shape({ before: open })));
  });

  test("the same with a save over the unknown bytes while the reconcile ran", () => {
    const before = (w: World) => {
      open(w);
      w.ledger.recordUserSave({
        device: A,
        path: P,
        contentHash: C4,
        derivedFromHash: C3,
        priorLocalHash: C3,
      });
    };
    assertClean(aboutF(shape({ before, deleted: C4 })));
  });

  test("near miss: no reconcile was ever open", () => {
    reported({ before: () => {} });
  });

  test("near miss: the reconcile had finished before the delete", () => {
    reported({
      before: (w) => {
        open(w);
        w.ledger.recordReconcileFinished(A);
      },
    });
  });

  test("near miss: the reconcile was another device's", () => {
    reported({ before: (w) => w.ledger.recordReconcileStarted(B) });
  });

  test("near miss: the deleted bytes are a content of F, so the reconcile binds them", () => {
    reported({ before: open, deleted: C1 });
  });

  test("near miss: the user's save there during the reconcile replaced a content of F", () => {
    reported({
      before: (w) => {
        open(w);
        w.ledger.recordUserSave({
          device: A,
          path: P,
          contentHash: C4,
          derivedFromHash: null,
          priorLocalHash: C1,
        });
      },
      deleted: C4,
    });
  });

  test("near miss: A staged F's content since the reconcile began, as a download does", () => {
    reported({
      before: (w) => {
        open(w);
        w.ledger.recordContentStaged({ device: A, contentHash: C1 });
      },
    });
  });

  test("near miss: A had offered the local file before the user deleted it", () => {
    reported({
      before: (w) => {
        open(w);
        w.ledger.recordOperationSent({
          device: A,
          operationId: op("OF"),
          kind: "reconcile-offer",
          file: null,
          path: P,
          base: null,
          contentHash: C3,
          fromQueuedOperation: false,
        });
      },
    });
  });

  test("seed 686 (recovery) at full length: A deleted notes/b.md before its reconcile held the file", () => {
    const { result } = runSeedReport({ seed: 686, profile: "recovery" });
    assert.deepEqual(
      result.violations.map((v) => v.message),
      [],
    );
  });
});
