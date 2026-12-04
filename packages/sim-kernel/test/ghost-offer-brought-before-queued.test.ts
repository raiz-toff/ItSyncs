/**
 * G5 for FR-068 under owner decision J (seed 516, device B), as in
 * `ghost-offer-older-bytes-in-reconcile.test.ts` but for where the queued work came from: the user
 * saved the file at S and moved it to D before the device took the save up, so the create was durably
 * queued at D. A cold-start reconcile freezes it as an offer at D, the user moves the file on to Q and
 * saves it again, the scan offers it at Q (G1), and the frozen offer commits a second file at D (G2).
 *
 * Still reported: the create queued at S or not at all, a machine's move to D, and the move on to Q
 * made before the reconcile.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const G1 = file("G1");
const G2 = file("G2");
const S = path("notes/s.md");
const D = path("daily/a.md");
const Q = path("archive/b.md");

interface Options {
  readonly queuedAt?: VaultPath | null;
  readonly toD?: "before-queued" | "machine";
  readonly toQ?: "in-reconcile" | "before-reconcile";
  readonly savedAgain?: boolean;
}

function world(options: Options = {}): World {
  const { queuedAt = D, toD = "before-queued", toQ = "in-reconcile", savedAgain = true } = options;
  const w = new World();
  const move = (fromPath: VaultPath, toPath: VaultPath) =>
    w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
  w.ledger.recordUserSave({
    device: A,
    path: S,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  if (toD === "before-queued") move(S, D);
  if (toD === "machine") {
    w.ledger.recordLocalMove({ device: A, fromPath: S, toPath: D, contentHash: C2 });
  }
  w.ledger.recordVaultRead({ device: A, path: D, contentHash: C2 });
  if (queuedAt !== null) {
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: queuedAt },
    });
  }
  if (toQ === "before-reconcile") move(D, Q);
  w.ledger.recordReconcileStarted(A);
  if (toQ === "in-reconcile") move(D, Q);
  if (savedAgain) {
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
  }
  const now = savedAgain ? C3 : C2;
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: now });
  const offer = (id: string, at: VaultPath, contentHash: typeof C2, fromQueuedOperation: boolean) =>
    w.ledger.recordOperationSent({
      device: A,
      operationId: op(id),
      kind: "reconcile-offer",
      file: null,
      path: at,
      base: null,
      contentHash,
      fromQueuedOperation,
    });
  offer("OF1", Q, now, false);
  w.commit({ op: "OF1", rev: "RG1", kind: "create", hash: now, file: G1, path: Q });
  offer("OF2", D, C2, true);
  w.commit({ op: "OF2", rev: "RG2", kind: "create", hash: C2, file: G2, path: D });
  return w;
}

const explained = (w: World) => w.ledger.identity.explanationOf(rev("RG2")) !== null;

describe("decision J: the queued create's file was brought to its path by the user before it was queued", () => {
  test("seed 516: the second file joins the family of the first", () => {
    for (const savedAgain of [true, false]) {
      const w = world({ savedAgain });
      assert.ok(explained(w));
      assert.deepEqual(w.ledger.identity.findings, []);
      const logical = w.ledger.identity.linkOf(G1);
      assert.ok(logical !== null && w.ledger.identity.familyOf(logical).has(G2));
    }
  });

  for (const [name, options] of [
    ["the create was queued where the user saved it", { queuedAt: S }],
    ["nothing was queued", { queuedAt: null }],
    ["a machine moved the file to the path", { toD: "machine" }],
    ["the user moved it on before the reconcile", { toQ: "before-reconcile" }],
  ] as [string, Options][]) {
    test(`still reported: ${name}`, () => {
      assert.equal(explained(world(options)), false);
    });
  }
});
