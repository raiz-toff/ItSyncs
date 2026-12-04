/**
 * Owner decision F (2026-11-22), twice in a row at one path (seed 805, crash-heavy, full length,
 * device A). While the device is down the file at P leaves unobserved. The user saves a new file
 * there just before the device crashes again, and that file leaves unobserved too, never sent. The file the user
 * then saves at P continues the file that left, which itself continued the first one, so the device
 * sends it as an edit of F on the content it last held of F. INV-11 follows the chain back to the
 * content the server holds, as it does across one such removal.
 */
import { test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/index.js";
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
  h,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function saveNew(w: World, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** F left P unobserved, a new file holding C2 was saved there and left unobserved, then C3. */
function vacatedTwice(w: World): void {
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  // Saved just before the next crash: the device never read it.
  saveNew(w, C2);
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  restart(w);
  saveNew(w, C3);
}

/** A sends the file at P as an edit of F on `base`, and it commits. */
function editOfF(w: World, base: typeof R1): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base,
    contentHash: C3,
  });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C3 });
  w.decide(A, "OE", "edit", "committed", { base, hash: C3, revisions: [rev("RE")] });
}

test("decision F: a file saved where two files left unobserved in turn is an edit of the content the server holds", () => {
  const w = new World();
  vacatedTwice(w);
  editOfF(w, R1);
  assertClean(checkInv11(w.state, w.ledger));
});

test("near miss: the same edit naming a base that holds other content is reported", () => {
  const w = new World();
  w.edit(B, "OB", "R2", C4, R1, C1);
  vacatedTwice(w);
  editOfF(w, rev("R2"));
  assertFinding(checkInv11(w.state, w.ledger), "INV-11", "base-content", /derived from sha256:c1/);
});

test("near miss: when the device sent the middle file, the edit is derived from that file's content", () => {
  const w = new World();
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  saveNew(w, C2);
  restart(w);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "OM", rev: "R2", kind: "edit", hash: C2 });
  w.decide(A, "OM", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  restart(w);
  saveNew(w, C3);
  editOfF(w, R1);
  assertFinding(checkInv11(w.state, w.ledger), "INV-11", "base-content", /derived from sha256:c2/);
});

const X = path("notes/x.md");
const K = file("K");
const C5 = h("c5");

function saveAt(w: World, at: VaultPath, hash: ContentHash, prior: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
}

/**
 * A queues the create of K at X and goes down. The user moves K away, saves C3 at X, deletes it and
 * saves C4 there, all in one down time. A then sends the create and the file at X as an edit of K.
 */
function movedAwayThenDeleted(base: "RK2" | "R2" = "RK2", taken = false): World {
  const w = new World();
  saveAt(w, X, C2, null);
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: X },
  });
  // The user saves K elsewhere and brings it back, and A takes all of it in.
  const there = path("daily/k.md");
  const moved = (fromPath: VaultPath, toPath: VaultPath): void => {
    w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "move",
      toPaths: [toPath],
    });
  };
  moved(X, there);
  saveAt(w, there, C5, C2);
  w.ledger.recordVaultRead({ device: A, path: there, contentHash: C5 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE0"),
    contentHash: C5,
    target: { queued: op("OC") },
  });
  moved(there, X);
  if (!taken) crash(w);
  w.ledger.recordUserMove({
    device: A,
    fromPath: X,
    toPath: path("todo.md"),
    leavesSyncedSet: false,
  });
  if (taken) {
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "move",
    });
    crash(w);
  }
  saveAt(w, X, C3, null);
  w.ledger.recordUserDelete({ device: A, path: X, localHash: C3 });
  saveAt(w, X, C4, null);
  restart(w);
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C4 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C4,
    target: { queued: op("OC") },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: X,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RK", kind: "create", hash: C2, file: K, path: X });
  w.decide(A, "OC", "create", "committed", { hash: C2, file: K, path: X, revisions: [rev("RK")] });
  w.acknowledge(A, "OC", "committed", rev("RK"), C2);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE0"),
    kind: "edit",
    file: K,
    path: X,
    base: rev("RK"),
    contentHash: C5,
  });
  w.commit({ op: "OE0", rev: "RK2", kind: "edit", hash: C5, file: K, path: X });
  w.decide(A, "OE0", "edit", "committed", { base: rev("RK"), hash: C5, revisions: [rev("RK2")] });
  w.acknowledge(A, "OE0", "committed", rev("RK2"), C5);
  if (base === "R2") {
    w.commit({ op: "OB", rev: "R2", kind: "edit", hash: h("c6"), file: K, path: X, origin: "web" });
  }
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: K,
    path: X,
    base: rev(base),
    contentHash: C4,
  });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C4, file: K, path: X });
  w.decide(A, "OE", "edit", "committed", { base: rev(base), hash: C4, revisions: [rev("RE")] });
  return w;
}

test("user-choices seed 1042: the first file, a queued create, moved away in the same down time", () => {
  const w = movedAwayThenDeleted();
  assertClean(w.ledger.identity.findings);
  assertClean(checkInv11(w.state, w.ledger));
});

test("near miss: that edit naming a base that holds other content is reported", () => {
  const w = movedAwayThenDeleted("R2");
  assertFinding(checkInv11(w.state, w.ledger), "INV-11", "base-content", /derived from sha256:c5/);
});

test("near miss: the device took the move in, so the file saved there is no continuation", () => {
  const w = movedAwayThenDeleted("RK2", true);
  assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical file/);
});
