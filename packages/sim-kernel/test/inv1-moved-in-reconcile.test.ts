/**
 * INV-1 and a user move during a cold-start reconcile (owner decisions J and AK; seeds 299, 779,
 * 296). While the device reconciles, the vault event of a user's rename of a bound file is dropped
 * on purpose when the reconcile writes a server file at the rename's target (`forgetBroughtTo`):
 * the renamed file stays bound where it was, with no local file (FR-119), and the next scan
 * reports it missing. That user move explains the missing item.
 *
 * Accepted only when the user moved the file away from the item's path on that device, the device
 * was in a reconcile at that time, and the device wrote a server file at the move's target later
 * in that same reconcile.
 *
 * Still reported: the same move with no reconcile; a reconcile that ended before the move; a
 * target the reconcile did not write; a write after the reconcile ended; a write made before the
 * move; a write at another path; a move away from another path; another device's move; and the
 * user's request to download the file again.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  F,
  file,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("archive/target.md");
const OTHER = path("archive/other.md");
const G = file("G");

interface Shape {
  /** The device whose user moves the file. */
  mover?: typeof A;
  reconcile?: "open" | "none" | "ended-before";
  /** Where the reconcile writes the server file, relative to the move. */
  write?: "after" | "none" | "elsewhere" | "before" | "after-reconcile";
  from?: typeof P;
}

/** A moves F from P to Q during a reconcile, which writes the server file G at Q. F is missing. */
function movedDuringReconcile(w: World, shape: Shape = {}): void {
  const { mover = A, reconcile = "open", write = "after", from = P } = shape;
  const dropped = write === "none" || write === "elsewhere";
  if (reconcile === "ended-before") {
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
  }
  if (reconcile === "open") w.ledger.recordReconcileStarted(A);
  if (write === "before") w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordUserMove({ device: mover, fromPath: from, toPath: Q, leavesSyncedSet: false });
  if (!dropped) {
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
    w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: Q });
  }
  if (write === "after" || write === "after-reconcile") {
    if (write === "after-reconcile") w.ledger.recordReconcileFinished(A);
    w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C2 });
  }
  if (write === "elsewhere") w.ledger.recordLocalWrite({ device: A, path: OTHER, contentHash: C2 });
  if (reconcile === "open" && write !== "after-reconcile") w.ledger.recordReconcileFinished(A);

  const a = w.dev(A);
  a.files = a.files.filter((f) => f.path !== P);
  a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
  if (!dropped) {
    a.files.push({ path: Q, contentHash: C2 });
    a.bindings.push({ file: G, path: Q, baseHash: C2 });
    const b = w.dev(B);
    b.files.push({ path: Q, contentHash: C2 });
    b.bindings.push({ file: G, path: Q, baseHash: C2 });
  }
}

function reported(w: World): void {
  assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /notes\/a\.md/);
}

describe("INV-1: a file the user moved during a reconcile that wrote its target (decision AK)", () => {
  test("accepted: moved away, a reconcile open, a server file written at the target", () => {
    const w = new World();
    movedDuringReconcile(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("still reported: the same move with no reconcile", () => {
    const w = new World();
    movedDuringReconcile(w, { reconcile: "none", write: "after" });
    reported(w);
  });

  test("still reported: a reconcile that ended before the move", () => {
    const w = new World();
    movedDuringReconcile(w, { reconcile: "ended-before" });
    reported(w);
  });

  test("still reported: a target the reconcile did not write", () => {
    const w = new World();
    movedDuringReconcile(w, { write: "none" });
    reported(w);
  });

  test("still reported: the reconcile wrote another path", () => {
    const w = new World();
    movedDuringReconcile(w, { write: "elsewhere" });
    reported(w);
  });

  test("still reported: the target was written before the move", () => {
    const w = new World();
    movedDuringReconcile(w, { write: "before" });
    reported(w);
  });

  test("still reported: the target was written after the reconcile ended", () => {
    const w = new World();
    movedDuringReconcile(w, { write: "after-reconcile" });
    reported(w);
  });

  test("still reported: the user moved the file away from another path", () => {
    const w = new World();
    movedDuringReconcile(w, { from: OTHER });
    reported(w);
  });

  test("still reported: another device's user made the move", () => {
    const w = new World();
    movedDuringReconcile(w, { mover: B });
    reported(w);
  });

  test("still reported: the user asked to download the file again and it is not there", () => {
    const w = new World();
    movedDuringReconcile(w);
    w.ledger.recordDownloadAgainChoice({ device: A, file: F });
    reported(w);
  });

  test("still reported: no missing item", () => {
    const w = new World();
    movedDuringReconcile(w);
    const a = w.dev(A);
    a.items = a.items.filter((i) => i.kind !== "missing");
    reported(w);
  });

  test("still reported: a different file with a missing item and no move", () => {
    const w = new World();
    movedDuringReconcile(w);
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== Q);
    a.items.push({ kind: "missing", path: Q, file: G, contentHash: null });
    const hits = checkInv1(w.state, w.ledger).filter((f) => f.clause === "device:local-absent");
    assert.equal(hits.length, 1, "only G is reported: F's item has the move for its cause");
    assert.match(hits[0]?.message ?? "", /file G /);
  });
});

/**
 * Owner decision J (seed 1883): the reconcile read the moved bytes at the move's target and offered
 * them there, and the server committed the offer as a new file G. The rename is dropped on purpose
 * (`forgetBroughtToOffer`, seed 336): the local file is G's, and F has none.
 */
interface Offered {
  reconcile?: "open" | "none" | "ended-before";
  /** When the offer goes out, relative to the user's move. */
  offer?: "after" | "before" | "elsewhere";
  /** Whose bytes the offer at the target carries. */
  carries?: "moved" | "later-save" | "another-file";
  answer?: "committed" | "conflict-copy" | "unacknowledged";
  /** A rule the reconcile never read covers the move's source, and has ended since. */
  rule?: boolean;
}

function offeredWhereMoved(w: World, shape: Offered = {}): void {
  const { reconcile = "open", offer = "after", carries = "moved", answer = "committed" } = shape;
  const hash = carries === "moved" ? C1 : C2;
  const at = offer === "elsewhere" ? OTHER : Q;
  const send = (): void => {
    w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OG"),
      kind: "reconcile-offer",
      file: null,
      path: at,
      base: null,
      contentHash: hash,
      fromQueuedOperation: false,
    });
  };
  const save = (prior: typeof C1 | null, where: typeof Q): void => {
    w.ledger.recordUserSave({
      device: A,
      path: where,
      contentHash: C2,
      derivedFromHash: prior,
      priorLocalHash: prior,
    });
  };
  if (reconcile === "ended-before") {
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
  }
  if (reconcile === "open") w.ledger.recordReconcileStarted(A);
  if (offer === "before") send();
  const rule = shape.rule
    ? w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" })
    : null;
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  if (rule !== null) w.ledger.endCause(rule);
  if (carries === "later-save") save(C1, Q);
  if (carries === "another-file") {
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C1 });
    save(null, Q);
  }
  if (offer !== "before") send();
  const kind = answer === "conflict-copy" ? "conflict-copy" : "create";
  w.commit({ op: "OG", rev: "RG", kind, hash, file: G, path: at });
  w.decide(A, "OG", "reconcile-offer", answer === "conflict-copy" ? answer : "committed", {
    hash,
    revisions: [rev("RG")],
    file: null,
    path: at,
  });
  if (answer !== "unacknowledged") w.acknowledge(A, "OG", answer, rev("RG"), hash);
  if (reconcile === "open") w.ledger.recordReconcileFinished(A);

  const a = w.dev(A);
  a.files = a.files.filter((f) => f.path !== P);
  a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
  a.files.push({ path: at, contentHash: hash });
  a.bindings.push({ file: G, path: at, baseHash: hash });
  const b = w.dev(B);
  b.files.push({ path: at, contentHash: hash });
  b.bindings.push({ file: G, path: at, baseHash: hash });
}

describe("INV-1: a file the user moved during a reconcile that offered it at the target (decision J)", () => {
  test("seed 1883: the moved bytes were committed as a new file at the target", () => {
    const w = new World();
    offeredWhereMoved(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("the user saved the moved file before the reconcile read it", () => {
    const w = new World();
    offeredWhereMoved(w, { carries: "later-save" });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("user-choices seed 913: so it is when a rule covered where the move began", () => {
    const w = new World();
    offeredWhereMoved(w, { rule: true });
    assertClean(checkInv1(w.state, w.ledger));
  });

  const nearMisses: readonly (readonly [string, Offered])[] = [
    ["such a rule and no reconcile", { rule: true, reconcile: "none" }],
    ["such a rule and another file's bytes", { rule: true, carries: "another-file" }],
    ["such a rule and an offer at another path", { rule: true, offer: "elsewhere" }],
    ["no reconcile", { reconcile: "none" }],
    ["the reconcile ended before the move", { reconcile: "ended-before" }],
    ["the offer was sent before the move", { offer: "before" }],
    ["the offer was made at another path", { offer: "elsewhere" }],
    ["the offer carried another file the user put there", { carries: "another-file" }],
    ["the offer was answered with a conflict copy", { answer: "conflict-copy" }],
    ["the device was never answered", { answer: "unacknowledged" }],
  ];
  for (const [name, shape] of nearMisses) {
    test(`still reported: ${name}`, () => {
      const w = new World();
      offeredWhereMoved(w, shape);
      reported(w);
    });
  }
});
