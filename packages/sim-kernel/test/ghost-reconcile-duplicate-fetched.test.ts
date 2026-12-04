/**
 * Owner decisions J and AK when the user moves a file before the reconcile reaches it (seeds 686 and
 * 2963). The reconcile offers nothing of the file: it finds the old path empty, downloads the
 * server's file there, and after the reconcile the device creates the moved file where the user put
 * it. Two files with the same content are decision J's duplicate. And a file moved twice in one
 * reconcile is missing where it was when the reconcile wrote a server file at the last target
 * (decision AK), as when it was moved once (`inv1-moved-in-reconcile.test.ts`).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");
const S = path("archive/s.md");

interface Options {
  readonly reconcile?: boolean;
  readonly download?: "in" | "none" | "before the move" | "after the reconcile" | "other file";
  readonly writeAt?: VaultPath | null;
  readonly moveRecorded?: boolean;
  readonly moveAfterReconcile?: boolean;
  readonly createAt?: VaultPath;
  /** The user first moved the file from P to here, before the reconcile. */
  readonly via?: VaultPath;
  /** Where that earlier move ended, when not where the move in the reconcile began. */
  readonly viaTo?: VaultPath;
  readonly viaBy?: typeof A;
}

/** True when A's create of F's bytes at Q, with F fetched again at P, is explained. */
function explained(options: Options = {}): boolean {
  const { reconcile = true, download = "in", writeAt = P } = options;
  const w = new World();
  if (download === "other file") {
    w.commit({ op: "OG0", rev: "RG0", kind: "create", hash: C1, file: file("G0"), path: S });
  }
  const fetch = () => {
    const revision = download === "other file" ? rev("RG0") : R1;
    w.ledger.recordDownload({ device: A, revision, contentHash: C1 });
    if (writeAt !== null) {
      w.ledger.recordLocalWrite({ device: A, path: writeAt, contentHash: C1 });
    }
  };
  const move = () =>
    w.ledger.recordUserMove({
      device: A,
      fromPath: options.via ?? P,
      toPath: Q,
      leavesSyncedSet: false,
    });
  if (options.via !== undefined) {
    w.ledger.recordUserMove({
      device: options.viaBy ?? A,
      fromPath: P,
      toPath: options.viaTo ?? options.via,
      leavesSyncedSet: false,
    });
  }
  if (reconcile) w.ledger.recordReconcileStarted(A);
  if (download === "before the move") fetch();
  if (!options.moveAfterReconcile) move();
  if (download === "in" || download === "other file") fetch();
  if (reconcile) w.ledger.recordReconcileFinished(A);
  if (options.moveAfterReconcile) move();
  if (download === "after the reconcile") fetch();
  if (options.moveRecorded) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  }
  const at = options.createAt ?? Q;
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: C1,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C1, file: G, path: at });
  return (
    w.ledger.identity.explanationOf(rev("RG")) !== null && w.ledger.identity.findings.length === 0
  );
}

describe("decision J: moved before the reconcile reached the file, which it fetched at the old path", () => {
  test("seed 686: the create of the moved file is explained", () => {
    assert.equal(explained(), true);
  });

  test("seed 1658: moved twice, and fetched where the first of the moves began", () => {
    assert.equal(explained({ via: path("notes/via.md") }), true);
  });

  const nearMisses: [string, Options][] = [
    ["no reconcile", { reconcile: false }],
    ["the device downloaded nothing", { download: "none" }],
    ["the download came before the move", { download: "before the move" }],
    ["the download came after the reconcile", { download: "after the reconcile" }],
    ["the downloaded revision is another file's", { download: "other file" }],
    ["the device wrote nothing at the old path", { writeAt: null }],
    ["the device wrote at another path", { writeAt: S }],
    ["the device recorded the move", { moveRecorded: true }],
    ["the move was made after the reconcile", { moveAfterReconcile: true }],
    [
      "the earlier move did not lead to where the later one began",
      { via: path("notes/via.md"), viaTo: path("notes/else.md") },
    ],
    ["the earlier move was another user's", { via: path("notes/via.md"), viaBy: B }],
    ["moved twice, but fetched at another path", { via: path("notes/via.md"), writeAt: S }],
    ["the create is at a path the user did not move the file to", { createAt: S }],
  ];
  for (const [name, options] of nearMisses) {
    test(`still reported: ${name}`, () => {
      assert.equal(explained(options), false);
    });
  }
});

describe("decision AK: moved twice in one reconcile", () => {
  interface Twice {
    readonly second?: VaultPath | null;
    readonly secondFrom?: VaultPath;
    readonly secondAfterReconcile?: boolean;
    readonly wroteAt?: VaultPath;
    readonly mover?: typeof A;
  }

  function missingExplained(options: Twice = {}): boolean {
    const { wroteAt = S, mover = A } = options;
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: wroteAt });
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    const second = () =>
      w.ledger.recordUserMove({
        device: mover,
        fromPath: options.secondFrom ?? Q,
        toPath: S,
        leavesSyncedSet: false,
      });
    if (!options.secondAfterReconcile) second();
    w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: wroteAt });
    w.ledger.recordLocalWrite({ device: A, path: wroteAt, contentHash: C2 });
    w.ledger.recordReconcileFinished(A);
    if (options.secondAfterReconcile) second();
    return w.ledger.movedInReconcileExplains(A, F, P);
  }

  test("seed 686: the reconcile wrote a server file at the last target", () => {
    assert.equal(missingExplained(), true);
  });

  test("still reported: the reconcile wrote neither target", () => {
    assert.equal(missingExplained({ wroteAt: path("archive/other.md") }), false);
  });

  test("still reported: the second move did not start where the first ended", () => {
    assert.equal(missingExplained({ secondFrom: path("notes/else.md") }), false);
  });

  test("still reported: the second move was made after the reconcile", () => {
    assert.equal(missingExplained({ secondAfterReconcile: true }), false);
  });

  test("still reported: another device's user made the second move", () => {
    assert.equal(missingExplained({ mover: B }), false);
  });
});
