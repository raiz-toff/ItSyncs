/**
 * Decision J in the ledger: the user moved a file inside a cold-start reconcile that had not reached it,
 * so it offered nothing of it, and after the reconcile the device sends the moved file as a new one.
 *
 * - Seed 5890: the server had moved the file meanwhile, so the reconcile fetched it where the server
 *   has it, which is neither where the user's move began nor where it went.
 * - Seed 5736, with decision I: the reconcile began under a selective-sync rule covering where the
 *   move began, and the rule ended before the move; it fetches the file there only later.
 *
 * Still reported: a file fetched where the user put it, one fetched before the move, a move outside
 * the reconcile; and a rule that began after the reconcile, one that ended before it, and a rule of
 * another folder.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clauses, commitsNew, queue, REPORTED, read, userMove } from "./history-kit.js";
import { A, C1, file, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const Y = path("daily/y.md");
const G = file("G");

function created(w: World): string[] {
  read(w, Q, C1);
  queue(w, "OC", { path: Q }, C1);
  w.ledger.recordOperationSent({
    device: A,
    operationId: "OC" as never,
    kind: "create",
    file: null,
    path: Q,
    base: null,
    contentHash: C1,
  });
  commitsNew(w, "OC", Q, C1, G);
  return clauses(w);
}

describe("seed 5890: fetched where the server had moved it", () => {
  function world(
    at: typeof Y,
    order: "move first" | "fetch first" | "move after" = "move first",
  ): World {
    const w = new World();
    w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: at });
    w.ledger.recordReconcileStarted(A);
    const fetch = (): void => {
      w.ledger.recordDownload({ device: A, revision: rev("RM"), contentHash: C1 });
      w.ledger.recordLocalWrite({ device: A, path: at, contentHash: C1 });
    };
    if (order === "fetch first") fetch();
    if (order !== "move after") userMove(w, P, Q);
    if (order !== "fetch first") fetch();
    w.ledger.recordReconcileFinished(A);
    if (order === "move after") userMove(w, P, Q);
    return w;
  }

  test("the create of the moved file is explained", () => {
    assert.deepEqual(created(world(Y)), []);
  });

  test("still reported: the file was fetched before the move", () => {
    assert.ok(created(world(Y, "fetch first")).length > 0);
  });

  test("still reported: the user moved it after the reconcile", () => {
    assert.ok(created(world(Y, "move after")).length > 0);
  });

  test("still reported: the file was fetched where the user put it", () => {
    assert.ok(created(world(Q)).length > 0);
  });
});

describe("seed 5736: the reconcile began under a rule covering where the move began", () => {
  interface Options {
    readonly rule?: string;
    readonly began?: "before" | "after";
    readonly ended?: "before the reconcile" | "in it";
  }
  function world(options: Options = {}): World {
    const w = new World();
    const start = (): ReturnType<World["ledger"]["recordSelectiveSyncRule"]> =>
      w.ledger.recordSelectiveSyncRule({ device: A, pathRule: options.rule ?? "notes/" });
    let cause = options.began === "after" ? null : start();
    const ended = options.ended ?? "in it";
    if (cause !== null && ended === "before the reconcile") w.ledger.endCause(cause);
    w.ledger.recordReconcileStarted(A);
    cause ??= start();
    if (ended === "in it") w.ledger.endCause(cause);
    userMove(w, P, Q);
    w.ledger.recordReconcileFinished(A);
    return w;
  }

  test("the create of the moved file is explained", () => {
    assert.deepEqual(created(world()), []);
  });

  for (const [why, options] of [
    ["the rule began after the reconcile", { began: "after" }],
    ["the rule ended before the reconcile", { ended: "before the reconcile" }],
    ["the rule covers another folder", { rule: "daily/" }],
  ] as const) {
    test(`still reported: ${why}`, () => {
      assert.ok(created(world(options)).includes(REPORTED));
    });
  }
});
