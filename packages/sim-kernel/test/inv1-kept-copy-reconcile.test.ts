/**
 * INV-1 and the untouched local copy of a file the server deleted (FR-045, owner ruling of 2026-12-01
 * applied to a reconcile; seed 3676, recovery). Device A holds F at notes/a.md under its own rule over
 * notes/. The file is deleted on the server, A never pulls the delete, and A reconciles under the rule:
 * the manifest names no deleted file and nothing under the rule is offered. A keeps its copy and does
 * not send it as a new file, which would bring the deleted file back. INV-1 accepts A's record of the
 * kept copy for exactly that.
 *
 * The same when A pulls the delete while its rule stands (seed 111): it removes nothing under the rule.
 *
 * Still reported: no record, other bytes in the local file, a record of other content, the file live
 * again, a delete at another path, A's own delete, a delete A pulled under no rule over the path, no
 * reconcile since a delete never pulled, a reconcile begun under no rule over the path, another
 * device's rule, a save or a move of the user's there since the delete, and a delete under an earlier
 * epoch.
 */
import { describe, test } from "node:test";
import type { Seq } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  E1,
  E2,
  F,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const OTHER = path("notes/other.md");

interface Options {
  /** The rule A reconciles under. */
  readonly rule?: { readonly device: typeof A; readonly pathRule: string } | null;
  /** What happens between the delete and A's reconcile. */
  readonly between?: (w: World) => void;
  readonly reconciles?: boolean;
  readonly deletedAt?: typeof P;
}

/** F is deleted on the server by the web client, and A reconciles under its rule without it. */
function deletedUnseen(options: Options = {}): World {
  const w = new World();
  const rule = options.rule === undefined ? { device: A, pathRule: "notes/" } : options.rule;
  if (rule !== null) w.ledger.recordSelectiveSyncRule(rule);
  w.commit({
    op: "OD",
    rev: "RD",
    kind: "delete",
    hash: C1,
    state: "deleted",
    origin: "web",
    path: options.deletedAt ?? P,
  });
  options.between?.(w);
  if (options.reconciles !== false) {
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
  }
  // B pulled the delete. A keeps its local file, with no binding.
  const b = w.dev(B);
  b.files = [];
  b.bindings = [];
  w.dev(A).bindings = [];
  return w;
}

function kept(w: World, contentHash = C1): void {
  w.dev(A).items.push({ kind: "kept-copy", path: P, file: F, contentHash });
}

function endRule(w: World): void {
  const rule = w.ledger.log.causes.find((cause) => cause.kind === "selective-sync");
  if (rule !== undefined) w.ledger.endCause(rule);
}

function pullsDelete(w: World, seq = 101n): void {
  w.ledger.recordEntryDelivered({
    device: A,
    epoch: E1,
    seq: seq as Seq,
    kind: "delete",
    file: F,
    revision: rev("RD"),
    path: P,
  });
}

function reported(w: World): void {
  assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /notes\/a\.md/);
}

describe("INV-1: the kept copy of a file deleted before a reconcile under the device's rule", () => {
  test("accepted: the record of the untouched copy, while the rule stands and after it ends", () => {
    const w = deletedUnseen();
    kept(w);
    assertClean(checkInv1(w.state, w.ledger));
    endRule(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("still reported: the local file with no record", () => {
    const w = deletedUnseen();
    endRule(w);
    reported(w);
  });

  test("still reported: the local file holds other bytes than the record", () => {
    const w = deletedUnseen();
    kept(w);
    w.dev(A).files = [{ path: P, contentHash: C2 }];
    reported(w);
  });

  test("accepted, seed 111: the copy holds an earlier revision of the file, which the device kept under its rule", () => {
    const w = new World();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C2, origin: "web" });
    w.commit({ op: "OD", rev: "RD", kind: "delete", hash: C2, state: "deleted", origin: "web" });
    pullsDelete(w, 102n);
    const a = w.dev(A);
    a.bindings = [];
    a.files = [{ path: P, contentHash: C1 }];
    w.dev(B).files = [];
    w.dev(B).bindings = [];
    kept(w, C1);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("still reported: a record of content the server never committed for the file", () => {
    const w = deletedUnseen();
    kept(w, C3);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    reported(w);
  });

  test("still reported: the file was deleted at another path", () => {
    const w = deletedUnseen({ deletedAt: OTHER });
    kept(w);
    reported(w);
  });

  test("still reported: the delete was this device's own", () => {
    const w = new World();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OD"),
      kind: "delete",
      file: F,
      path: null,
      base: rev("R1"),
      contentHash: null,
    });
    w.commit({ op: "OD", rev: "RD", kind: "delete", hash: C1, state: "deleted" });
    w.ledger.recordReconcileStarted(A);
    w.dev(A).bindings = [];
    kept(w);
    reported(w);
  });

  test("accepted, seed 111: the device pulled the delete while its rule stood, with no reconcile", () => {
    const w = deletedUnseen({ between: pullsDelete, reconciles: false });
    kept(w);
    assertClean(checkInv1(w.state, w.ledger));
    endRule(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("still reported: the device pulled the delete under no rule over the path", () => {
    for (const rule of [null, { device: A, pathRule: "archive/" }] as const) {
      const w = deletedUnseen({ rule, between: pullsDelete, reconciles: false });
      kept(w);
      reported(w);
    }
  });

  test("still reported: the rule ended before the pull, or began only after it, also with a reconcile under the rule since", () => {
    const ended = deletedUnseen({
      between: (world) => {
        endRule(world);
        pullsDelete(world);
      },
      reconciles: false,
    });
    kept(ended);
    reported(ended);
    const late = deletedUnseen({
      rule: null,
      between: (world) => {
        pullsDelete(world);
        world.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
      },
    });
    endRule(late);
    kept(late);
    reported(late);
  });

  test("still reported: the device has not reconciled since the delete", () => {
    const w = deletedUnseen({ reconciles: false });
    kept(w);
    reported(w);
  });

  test("still reported: the reconcile began under no rule of the device over the path", () => {
    for (const rule of [null, { device: A, pathRule: "archive/" }] as const) {
      const w = deletedUnseen({ rule });
      kept(w);
      reported(w);
    }
    const ended = deletedUnseen({
      between: endRule,
    });
    kept(ended);
    reported(ended);
  });

  test("still reported: another device's rule explains nothing on this device", () => {
    const w = deletedUnseen({ rule: { device: B as typeof A, pathRule: "notes/" } });
    kept(w);
    reported(w);
  });

  test("still reported: the user saved at the path since the delete, or moved a file there", () => {
    const saved = deletedUnseen({
      between: (world) =>
        world.ledger.recordUserSave({
          device: A,
          path: P,
          contentHash: C1,
          derivedFromHash: null,
          priorLocalHash: C1,
        }),
    });
    // The rule has ended, so it no longer explains what the user saved under it by itself.
    endRule(saved);
    kept(saved);
    reported(saved);
    const moved = deletedUnseen({
      between: (world) =>
        world.ledger.recordUserMove({
          device: A,
          fromPath: OTHER,
          toPath: P,
          leavesSyncedSet: false,
        }),
    });
    endRule(moved);
    kept(moved);
    reported(moved);
  });

  test("still reported: the delete stands in an earlier epoch's history", () => {
    const w = deletedUnseen();
    kept(w);
    w.state.server.currentEpoch = E2;
    reported(w);
  });

  test("still reported: the file is live again", () => {
    const w = deletedUnseen();
    w.commit({ op: "OR", rev: "RR", kind: "restore", hash: C1, origin: "restore" });
    kept(w);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /notes\/a\.md/);
  });
});
