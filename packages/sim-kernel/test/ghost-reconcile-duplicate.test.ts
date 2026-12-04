/**
 * Owner decision J (2026-11-22), "accept the duplicate": a cold-start reconcile may leave two server
 * files for one the user moved, or that a pulled change moved under it, while the reconcile ran.
 * The device offered the file's content, the file ended at a path the device never recorded, and
 * after the reconcile the device sends the bytes there as a create. The file at that path becomes a
 * new logical file in the old one's family (as for an unobserved move, decision F) and links to the
 * create's server file; the device's later edits of it trace to it (seed 296 at 9 actions).
 *
 * Still reported: such a create with no reconcile, a move made after the reconcile, a move the
 * device recorded, a reconcile that offered nothing of that file, a server file fetched elsewhere
 * after the reconcile, and bytes that do not trace to the file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");

function send(
  w: World,
  id: string,
  kind: "create" | "reconcile-offer" | "edit",
  at: VaultPath,
  hash: ContentHash,
): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind,
    file: kind === "edit" ? G : null,
    path: kind === "edit" ? null : at,
    base: kind === "edit" ? rev("RG") : null,
    contentHash: hash,
    ...(kind === "reconcile-offer" ? { fromQueuedOperation: false } : {}),
  });
}

const explained = (w: World, revision = "RG") =>
  w.ledger.identity.explanationOf(rev(revision)) !== null;

interface MovedOptions {
  readonly reconcile?: boolean;
  readonly offer?: boolean;
  readonly moveAfterReconcile?: boolean;
  readonly moveRecorded?: boolean;
}

/** A, in a reconcile, offers F's bytes at P; the user moves the file to Q; A then creates Q. */
function movedDuringReconcile(options: MovedOptions = {}): World {
  const w = new World();
  const reconcile = options.reconcile ?? true;
  if (reconcile) w.ledger.recordReconcileStarted(A);
  if (options.offer ?? true) send(w, "OF", "reconcile-offer", P, C1);
  const move = () =>
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  if (!options.moveAfterReconcile) move();
  if (reconcile) w.ledger.recordReconcileFinished(A);
  if (options.moveAfterReconcile) move();
  if (options.moveRecorded) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  }
  send(w, "OC", "create", Q, C1);
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C1, file: G, path: Q });
  return w;
}

describe("decision J: the user moved the file while the reconcile ran", () => {
  test("the create at the new path is a new server file in the file's family", () => {
    const w = movedDuringReconcile();
    assert.ok(explained(w));
    const logical = w.ledger.identity.linkOf(F);
    assert.ok(logical !== null);
    assert.ok(w.ledger.identity.familyOf(logical).has(G));
    assert.notEqual(w.ledger.identity.linkOf(G), logical);
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  test("the device's later edit of the new file traces to it", () => {
    const w = movedDuringReconcile();
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    send(w, "OE", "edit", Q, C2);
    w.commit({ op: "OE", rev: "RG2", kind: "edit", hash: C2, file: G, path: Q });
    assert.ok(explained(w, "RG2"));
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  test("still reported: no reconcile", () => {
    assert.equal(explained(movedDuringReconcile({ reconcile: false })), false);
  });

  test("still reported: the reconcile offered nothing of that file", () => {
    assert.equal(explained(movedDuringReconcile({ offer: false })), false);
  });

  test("still reported: the move was made after the reconcile finished", () => {
    assert.equal(explained(movedDuringReconcile({ moveAfterReconcile: true })), false);
  });

  test("still reported: the device recorded the move", () => {
    assert.equal(explained(movedDuringReconcile({ moveRecorded: true })), false);
  });

  test("still reported: bytes that do not trace to the file", () => {
    const w = new World();
    w.ledger.recordReconcileStarted(A);
    send(w, "OF", "reconcile-offer", P, C1);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordReconcileFinished(A);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: Q,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "OC", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
    assert.equal(explained(w), false);
  });
});

describe("decision J: the server's file was fetched at another path in the reconcile", () => {
  /** The server moved F to Q; A, reconciling, offered P and fetched F at Q, then saved P anew. */
  const fetchedElsewhere = (fetchAfterReconcile = false) => {
    const w = new World();
    w.commit({ op: "O-move", rev: "R2", kind: "move", hash: C1, path: Q });
    w.ledger.recordReconcileStarted(A);
    send(w, "OF", "reconcile-offer", P, C1);
    const fetch = () => {
      w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: Q });
      w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C1 });
    };
    if (!fetchAfterReconcile) fetch();
    w.ledger.recordReconcileFinished(A);
    if (fetchAfterReconcile) fetch();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    send(w, "OC", "create", P, C2);
    w.commit({ op: "OC", rev: "RG", kind: "create", hash: C2, file: G, path: P });
    return w;
  };

  test("the create at the kept path is a new server file in the file's family", () => {
    const w = fetchedElsewhere();
    assert.ok(explained(w));
    const logical = w.ledger.identity.linkOf(F);
    assert.ok(logical !== null && w.ledger.identity.familyOf(logical).has(G));
  });

  test("still reported: the server's file was fetched only after the reconcile", () => {
    assert.equal(explained(fetchedElsewhere(true)), false);
  });
});

describe("decision J: the device fetched the offered file back at the old path before it created the moved one (seed 818)", () => {
  interface RefetchedOptions {
    readonly reconcile?: boolean;
    readonly offer?: boolean;
    readonly afterReconcile?: boolean;
    readonly otherFileAtQ?: boolean;
  }

  /**
   * A, in a reconcile, offers F's bytes at P; the user moves the file to Q; A, finding P empty,
   * fetches F there again; after the reconcile A creates Q with the same bytes.
   */
  const refetched = (options: RefetchedOptions = {}): World => {
    const w = new World();
    const reconcile = options.reconcile ?? true;
    if (reconcile) w.ledger.recordReconcileStarted(A);
    if (options.offer ?? true) send(w, "OF", "reconcile-offer", P, C1);
    const moveAndFetch = () => {
      w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
      w.ledger.recordDelivery({ device: A, file: F, revision: rev("R1"), path: P });
      w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    };
    if (!options.afterReconcile) moveAndFetch();
    if (reconcile) w.ledger.recordReconcileFinished(A);
    if (options.afterReconcile) moveAndFetch();
    if (options.otherFileAtQ) {
      // The user deletes the moved file and saves another file with the same bytes at Q.
      w.ledger.recordUserDelete({ device: A, path: Q, localHash: C1 });
      w.ledger.recordUserSave({
        device: A,
        path: Q,
        contentHash: C1,
        derivedFromHash: null,
        priorLocalHash: null,
      });
    }
    send(w, "OC", "create", Q, C1);
    w.commit({ op: "OC", rev: "RG", kind: "create", hash: C1, file: G, path: Q });
    return w;
  };
  const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

  test("the create at the path the user moved the file to is explained", () => {
    const w = refetched();
    assert.deepEqual(clauses(w), []);
    assert.ok(explained(w));
    const logical = w.ledger.identity.linkOf(F);
    assert.ok(logical !== null && w.ledger.identity.familyOf(logical).has(G));
  });

  test("still reported: no reconcile", () => {
    const w = refetched({ reconcile: false });
    assert.ok(clauses(w).includes("G4:no-provenance"));
    assert.equal(explained(w), false);
  });

  test("still reported: the reconcile offered nothing of that file", () => {
    const w = refetched({ offer: false });
    assert.ok(clauses(w).includes("G4:no-provenance"));
    assert.equal(explained(w), false);
  });

  test("still reported: the move and the fetch came after the reconcile finished", () => {
    const w = refetched({ afterReconcile: true });
    assert.ok(clauses(w).includes("G4:no-provenance"));
    assert.equal(explained(w), false);
  });

  test("near miss: another file of the same bytes saved at the path is its own new file, not the duplicate", () => {
    const w = refetched({ otherFileAtQ: true });
    assert.deepEqual(clauses(w), []);
    const logical = w.ledger.identity.linkOf(F);
    assert.ok(logical !== null);
    assert.ok(!w.ledger.identity.familyOf(logical).has(G), "G is not in F's family");
  });
});
