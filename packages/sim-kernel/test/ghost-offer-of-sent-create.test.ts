/**
 * FR-068 (seed 1656, recovery, device C): a reconcile offers the content of a queued create at the
 * path the create was sent for. Decision J's duplicate put the ledger's record of the file at the
 * path the earlier reconcile fetched it at, so the create itself was explained by that rule; the
 * user then deleted the local file while the create's answer was outstanding. The offer carries what
 * the create carried.
 *
 * Still reported: an offer at another path, one not from a queued operation, one after the create
 * was acknowledged, and one when no create was sent.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, C1, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");
const S = path("archive/s.md");

interface Options {
  readonly offeredAt?: VaultPath;
  readonly fromQueued?: boolean;
  readonly acknowledged?: boolean;
  readonly sent?: boolean;
}

/** The clauses reported for A's offer of the create's content. */
function reported(options: Options = {}): string[] {
  const { offeredAt = Q, fromQueued = true, sent = true } = options;
  const w = new World();
  const { ledger } = w;
  ledger.recordReconcileStarted(A);
  ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  ledger.recordDownload({ device: A, revision: R1, contentHash: C1 });
  ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  ledger.recordReconcileFinished(A);
  ledger.recordVaultRead({ device: A, path: Q, contentHash: C1 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C1,
    target: { path: Q },
  });
  if (sent) {
    ledger.recordOperationSent({
      device: A,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: Q,
      base: null,
      contentHash: C1,
    });
    w.commit({ op: "OC", rev: "RG", kind: "create", hash: C1, file: G, path: Q });
    w.decide(A, "OC", "create", "committed", {
      file: G,
      path: Q,
      hash: C1,
      revisions: [rev("RG")],
    });
    if (options.acknowledged) w.acknowledge(A, "OC", "committed", rev("RG"), C1);
  }
  ledger.recordUserDelete({ device: A, path: Q, localHash: C1 });
  ledger.recordReconcileStarted(A);
  ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: offeredAt,
    base: null,
    contentHash: C1,
    fromQueuedOperation: fromQueued,
  });
  return ledger.identity.findings.filter((f) => f.message.includes("OF")).map((f) => f.clause);
}

describe("FR-068: a reconcile offers the content of a create it sent and had no answer for", () => {
  test("seed 1656: where the create was sent for", () => {
    assert.deepEqual(reported(), []);
  });

  const nearMisses: [string, Options][] = [
    ["at another path", { offeredAt: S }],
    ["not from a queued operation", { fromQueued: false }],
    ["the create was acknowledged", { acknowledged: true }],
    ["no create was sent", { sent: false }],
  ];
  for (const [name, options] of nearMisses) {
    test(`near miss: ${name}`, () => {
      assert.deepEqual(reported(options), ["G4:no-provenance"]);
    });
  }
});
