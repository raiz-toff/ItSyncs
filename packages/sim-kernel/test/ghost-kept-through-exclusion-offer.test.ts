/**
 * Owner decision I with FR-068, in the ledger (seed 2266, device C). A rule excludes a folder over a
 * file device A holds there (decision M), the server moves that file out of the folder, A writes it
 * where it now is and keeps the local file in the folder. A cold-start reconcile open while the rule
 * covered the folder dropped A's binding there. Once the folder is included again A queues
 * a create of that local file (`ghost-kept-through-exclusion.test.ts`), and a cold-start reconcile
 * offers the queued create before A sends it. The offer is that create.
 *
 * Still reported: the same offer when the rule still covers the path, when no create was queued
 * there, when the create had been acknowledged, when the offer is not of queued work, when the
 * device wrote the file there only after the rule began, and when no reconcile was open while the
 * rule covered the folder, or only one that finished before it began or began after it ended.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clauses,
  commitsNew,
  delivered,
  inFamily,
  queue,
  REPORTED,
  read,
  sendOffer,
  webChange,
} from "./history-kit.js";
import { A, C2, file, P, path, rev, World } from "./invariant-fixtures.js";

const X = path("archive/a.md");
const Y = path("notes/b.md");
const H = file("H");
const G = file("G");

interface Options {
  readonly ended?: boolean;
  readonly queued?: boolean;
  readonly acknowledged?: boolean;
  readonly fromQueue?: boolean;
  readonly writtenUnderRule?: boolean;
  /** When the earlier reconcile that dropped the binding in the folder ran. */
  readonly reconciled?: "under the rule" | "before it began" | "after it ended" | "never";
}

function world(options: Options = {}): World {
  const w = new World();
  const rule = () => w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  const under = options.writtenUnderRule ? rule() : null;
  webChange(w, "RH", "create", H, X, C2);
  delivered(w, "RH", "create", H, X);
  w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C2 });
  const reconciled = options.reconciled ?? "under the rule";
  const reconcile = (when: string): void => {
    if (reconciled !== when) return;
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
  };
  reconcile("before it began");
  const cause = under ?? rule();
  reconcile("under the rule");
  webChange(w, "RM", "move", H, Y, C2);
  delivered(w, "RM", "move", H, Y);
  w.ledger.recordLocalWrite({ device: A, path: Y, contentHash: C2 });
  if (options.ended ?? true) w.ledger.endCause(cause);
  reconcile("after it ended");
  read(w, X, C2);
  if (options.queued ?? true) queue(w, "OC", { path: X }, C2);
  if (options.acknowledged) w.acknowledge(A, "OC", "committed", rev("RH"), C2);
  w.ledger.recordReconcileStarted(A);
  sendOffer(w, "O2", X, C2, options.fromQueue ?? true);
  commitsNew(w, "O2", X, C2, G);
  return w;
}

test("seed 2266: the offer of the queued create is explained, and the local file there is the new one", () => {
  const w = world();
  assert.deepEqual(clauses(w), []);
  assert.ok(inFamily(w, H, G));
  assert.equal(w.ledger.identity.occupant(A, X)?.logical, w.ledger.identity.linkOf(G));
  assert.notEqual(w.ledger.identity.occupant(A, P)?.logical, w.ledger.identity.linkOf(G));
});

for (const [why, options] of [
  ["the rule still covers the path", { ended: false }],
  ["no create was queued there", { queued: false }],
  ["the create was acknowledged before", { acknowledged: true }],
  ["the offer is not of queued work", { fromQueue: false }],
  ["the device wrote the file there only under the rule", { writtenUnderRule: true }],
  ["no reconcile ran before the create was queued", { reconciled: "never" }],
  ["the reconcile finished before the rule began", { reconciled: "before it began" }],
  ["the reconcile began after the rule ended", { reconciled: "after it ended" }],
] as const) {
  test(`still reported: ${why}`, () => {
    assert.ok(clauses(world(options)).includes(REPORTED));
  });
}
