/**
 * INV-1 and the missing item an absent-marked create's acknowledgement puts on the file it binds
 * (owner decisions F, X and AH; seeds 43 and 109). The user removed the create's file while the
 * device was down, the device recorded the create absent and still sent it, and on acknowledging it
 * (`committed`, or `conflict-copy` binding the copy) it bound the new server file with no local
 * file and a missing item. That item is explained by the absence the device recorded for the
 * create, which the user's unobserved delete or move of the create's file caused.
 *
 * Still reported: the same binding when the create was not marked absent; a mark with no removal
 * the device never took in; a removal made before the create was queued; a removal the device took
 * in; a missing item that ended (the device wrote the file) and came back with no cause; another
 * file of the device; another device; and a user's request to download the file again.
 */
import { describe, test } from "node:test";
import type { FileId } from "@obsidockd/protocol";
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
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const N = path("daily/n.md");
const COPY = path("daily/n-copy.md");
const G = file("G");

/** The user saves a new file at N on A, which queues the create `OC` of it. */
function queuedCreate(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: N,
    contentHash: C1,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: N, contentHash: C1 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C1,
    target: { path: N },
  });
}

function removeWhileDown(w: World, how: "delete" | "move" = "delete"): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  if (how === "delete") w.ledger.recordUserDelete({ device: A, path: N, localHash: C1 });
  else {
    w.ledger.recordUserMove({
      device: A,
      fromPath: N,
      toPath: path("daily/elsewhere.md"),
      leavesSyncedSet: false,
    });
  }
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

/**
 * The server commits `OC` as the new file G at `at`, A acknowledges it and its commit removes the
 * create and puts G's missing item. A binds G with no local file at `at`.
 */
function acknowledged(
  w: World,
  options: { marked?: boolean; at?: typeof N; outcome?: "committed" | "conflict-copy" } = {},
): void {
  const { marked = true, at = N, outcome = "committed" } = options;
  if (marked) w.ledger.noteCreateAbsent(A, op("OC"), true);
  w.commit({ op: "OC", rev: "RC", kind: "create", hash: C1, file: G, path: at });
  w.acknowledge(A, "OC", outcome, rev("RC"), C1);
  w.ledger.noteAbsentCreateBound(A, op("OC"), [G]);
  w.ledger.noteCreateAbsent(A, op("OC"), false);
  const a = w.dev(A);
  a.bindings.push({ file: G, path: at, baseHash: C1 });
  a.items.push({ kind: "missing", path: at, file: G, contentHash: null });
  // B fetched the new file as the server has it.
  const b = w.dev(B);
  b.bindings.push({ file: G, path: at, baseHash: C1 });
  b.files.push({ path: at, contentHash: C1 });
}

function reported(w: World, on: FileId = G): void {
  assertFinding(
    checkInv1(w.state, w.ledger),
    "INV-1",
    "device:local-absent",
    new RegExp(`file ${on} `),
  );
}

describe("INV-1: the missing item of an acknowledged absent-marked create (decisions F, X, AH)", () => {
  test("accepted: committed, after the user deleted the create's file while A was down", () => {
    const w = new World();
    queuedCreate(w);
    removeWhileDown(w);
    acknowledged(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("accepted: committed, after the user moved the create's file while A was down", () => {
    const w = new World();
    queuedCreate(w);
    removeWhileDown(w, "move");
    acknowledged(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("accepted: conflict-copy, the copy bound missing at its own copy path (seed 109)", () => {
    const w = new World();
    queuedCreate(w);
    removeWhileDown(w);
    acknowledged(w, { at: COPY, outcome: "conflict-copy" });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("accepted: the user's later file at the create's path does not end the explanation (seed 43)", () => {
    const w = new World();
    queuedCreate(w);
    removeWhileDown(w);
    acknowledged(w);
    w.ledger.recordUserSave({
      device: A,
      path: N,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("still reported: the same binding when the create was not marked absent", () => {
    const w = new World();
    queuedCreate(w);
    removeWhileDown(w);
    acknowledged(w, { marked: false });
    reported(w);
  });

  test("still reported: marked absent, but the user removed nothing the device missed", () => {
    const w = new World();
    queuedCreate(w);
    acknowledged(w);
    reported(w);
  });

  test("still reported: a removal the device took in (it was running)", () => {
    const w = new World();
    queuedCreate(w);
    w.ledger.recordUserDelete({ device: A, path: N, localHash: C1 });
    acknowledged(w);
    reported(w);
  });

  test("still reported: a removal made before the create was queued", () => {
    const w = new World();
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    w.ledger.recordUserSave({
      device: A,
      path: N,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordUserDelete({ device: A, path: N, localHash: C2 });
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
    queuedCreate(w);
    acknowledged(w);
    reported(w);
  });

  test("still reported: marked, acknowledged, then written by the device and gone again with no cause", () => {
    const w = new World();
    queuedCreate(w);
    removeWhileDown(w);
    acknowledged(w);
    // The device wrote the file (a fetch): its commit removes the missing item.
    w.ledger.noteAbsentCreateEnded(A, G);
    const a = w.dev(A);
    a.items = a.items.filter((i) => !(i.kind === "missing" && i.file === G));
    a.files.push({ path: N, contentHash: C1 });
    assertClean(checkInv1(w.state, w.ledger));
    // Later it vanishes and the device reports it missing again.
    a.files = a.files.filter((f) => f.path !== N);
    a.items.push({ kind: "missing", path: N, file: G, contentHash: null });
    reported(w);
  });

  test("still reported: a different file of the device with a missing item and no cause", () => {
    const w = new World();
    queuedCreate(w);
    removeWhileDown(w);
    acknowledged(w);
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== path("notes/a.md"));
    a.items.push({ kind: "missing", path: path("notes/a.md"), file: F, contentHash: null });
    reported(w, F);
  });

  test("still reported: another device's removal explains nothing on this device", () => {
    const w = new World();
    queuedCreate(w);
    w.ledger.recordDeviceCrash({ device: B });
    w.ledger.judgeUnobserved(B);
    w.ledger.recordUserDelete({ device: B, path: N, localHash: C1 });
    w.ledger.recordDeviceRestart(B);
    w.ledger.judgeUnobserved(B);
    acknowledged(w);
    reported(w);
  });

  test("still reported: the user asked to download the file again and it is not there", () => {
    const w = new World();
    queuedCreate(w);
    removeWhileDown(w);
    acknowledged(w);
    w.ledger.recordDownloadAgainChoice({ device: A, file: G });
    reported(w);
  });
});
