/**
 * Decision AL with decision F at the path the followed move emptied (seed 763, mixed, device A).
 * Inside a cold-start reconcile device A offers the user's local file at P, where the user keeps
 * it, the file's own server file being elsewhere. The user then moves the local file from P to Q,
 * and the device takes no move item for it. The server commits the offer as a new server file G at
 * P and the device is told so: it binds P to G. Under decision AL the local file at Q is G's
 * logical file from then on, and the user's move from P to Q is G's move (`userMovesContinueAs`).
 * The user saves a new file at P. The device crashes, so the move is judged never taken in. After
 * the restart the device finds the new file at P, where it binds G, and sends it as an edit of G
 * (decision F, FR-045).
 *
 * The ledger judged the move against G's logical file, but the leaving that move recorded at P
 * still named the old logical file, so `foldIntoVacated` found no leaving of G's file at P and the
 * edit was refused as an edit of G with another file's bytes (INV-7 G3:conflicting-link). The
 * spec's G3 row says the followed moves are the new file's moves and are judged against it; the
 * leaving at P that the followed move made is then the new file's leaving too.
 *
 * Still reported: the same edit when the device took the move in, when the user moved the file
 * away before the offer was sent (nothing is followed), and when the edit names the old file's
 * server file instead of G.
 */
import { describe, test } from "node:test";
import type { FileId } from "@obsidockd/protocol";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C2,
  F,
  file,
  h,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const RG = rev("RG");
const AWAY = path("archive/a.md");
const Q = path("archive/c.md");
const C5 = h("c5");

/** The user saves C2 at P on A and A reads it; another device moved F away on the server. */
function savedAndMovedOnServer(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: AWAY });
}

function offerSent(w: World): void {
  w.ledger.recordReconcileStarted(A);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
    fromQueuedOperation: false,
  });
}

function userMovesAway(w: World): void {
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
}

/** The user saves a new file, C5, at the emptied path P. */
function newFileAtP(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C5,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** The server commits the offer as new server file G at P, and A is told so. */
function offerCommitted(w: World): void {
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  w.decide(A, "OF", "reconcile-offer", "committed", {
    file: G,
    path: P,
    hash: C2,
    revisions: [RG],
  });
  w.acknowledge(A, "OF", "committed", RG, C2);
}

/** A crashes and restarts, reads C5 at P and sends it as an edit of `target`. */
function crashAndEdit(w: World, target: FileId = G, base = RG): void {
  w.ledger.recordReconcileFinished(A);
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C5 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C5,
    target: { file: target },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: target,
    path: null,
    base,
    contentHash: C5,
  });
}

const findings = (w: World) => w.ledger.identity.findings;
const conflicting = (w: World): void =>
  assertFinding(findings(w), "INV-7", "G3:conflicting-link", /OE from device A/);

function chain(w: World, beforeCommit: (w: World) => void = () => {}): void {
  savedAndMovedOnServer(w);
  offerSent(w);
  userMovesAway(w);
  newFileAtP(w);
  beforeCommit(w);
  offerCommitted(w);
}

describe("accepted: the leaving a followed move made is the new file's leaving", () => {
  test("seed 763: a new file at the path the followed move emptied is sent as an edit of G", () => {
    const w = new World();
    chain(w);
    crashAndEdit(w);
    assertClean(findings(w));
  });

  test("the same when the new file is saved at P only after the offer was committed", () => {
    const w = new World();
    savedAndMovedOnServer(w);
    offerSent(w);
    userMovesAway(w);
    offerCommitted(w);
    newFileAtP(w);
    crashAndEdit(w);
    assertClean(findings(w));
  });
});

describe("still reported", () => {
  test("the device took the move in: it queued a move item for the file", () => {
    const w = new World();
    chain(w, (w) =>
      w.ledger.recordPathOperationQueued({
        device: A,
        files: [F],
        queued: [],
        kind: "move",
        toPaths: [Q],
      }),
    );
    crashAndEdit(w);
    conflicting(w);
  });

  test("the user moved the file away before the offer was sent: nothing is followed", () => {
    const w = new World();
    savedAndMovedOnServer(w);
    userMovesAway(w);
    newFileAtP(w);
    offerSent(w);
    offerCommitted(w);
    crashAndEdit(w);
    assertFinding(findings(w), "INV-7", "G3:unknown-target", /OE from device A/);
  });

  test("the edit names the old file's server file, not G", () => {
    const w = new World();
    chain(w);
    crashAndEdit(w, F, rev("RM"));
    conflicting(w);
  });
});
