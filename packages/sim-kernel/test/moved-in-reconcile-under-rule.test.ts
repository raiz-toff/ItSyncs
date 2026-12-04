/**
 * Decision M with a cold-start reconcile (user-choices seeds 3, 506, 679, 722 and 52). While device A
 * reconciles, which records no vault event, the user moves a file into a folder, and a rule that excludes
 * it begins. A first meets the file there under its rule, so it keeps it unbound and sends nothing: INV-1
 * explains it there, and a server file waiting for its path, and INV-7 its version. A crash, or the
 * reconcile beginning again, ends nothing of that.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { checkInv7 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, F, file, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const OUT = path("archive/other.md");
const W = path("todo.md");
const G = file("G");

interface Shape {
  readonly reconcile?: "none" | "finished" | "after move" | "other device" | "open";
  readonly crash?: boolean;
  readonly restarted?: boolean;
  readonly rule?: "archive/" | "daily/";
  readonly ended?: boolean;
  readonly to?: typeof P;
  readonly on?: boolean;
  readonly bytes?: typeof C2;
  readonly recorded?: boolean;
}

/** F is saved on A, moved to Q in a reconcile, and Q is excluded by a rule that begins then. */
function reported(shape: Shape = {}): string[] {
  const { reconcile = "open", crash = false, restarted = false, rule = "archive/" } = shape;
  const { ended = false, to = Q, on = false, bytes = C2, recorded = false } = shape;
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  if (recorded) {
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.recordEdit(A, C2);
  }
  if (reconcile === "other device") w.ledger.recordReconcileStarted(B);
  if (reconcile === "open" || reconcile === "finished") w.ledger.recordReconcileStarted(A);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: to, leavesSyncedSet: false });
  if (reconcile === "after move") w.ledger.recordReconcileStarted(A);
  if (reconcile === "finished") w.ledger.recordReconcileFinished(A);
  if (restarted) w.ledger.recordReconcileRestarted(A);
  const cause = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  if (crash) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordDeviceRestart(A);
  }
  if (on) w.ledger.recordUserMove({ device: A, fromPath: to, toPath: OUT, leavesSyncedSet: false });
  w.ledger.recordReconcileFinished(A);
  // The reconcile fetched the server's F where the server has it.
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  if (ended) w.ledger.endCause(cause);
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: Q, origin: "web" });
  const b = w.dev(B);
  b.files.push({ path: Q, contentHash: C3 });
  b.bindings.push({ file: G, path: Q, baseHash: C3 });
  const a = w.dev(A);
  a.files = [
    { path: P, contentHash: C1 },
    { path: Q, contentHash: bytes },
    { path: W, contentHash: C3 },
  ];
  a.bindings = [
    { file: F, path: P, baseHash: C1 },
    { file: G, path: W, baseHash: C3 },
  ];
  a.items.push({ kind: "blocked", path: W, file: G, contentHash: null, targetPath: Q });
  const found = checkInv1(w.state, w.ledger)
    .filter((f) => f.message.startsWith("device A"))
    .map((f) => f.clause);
  const lost = checkInv7(w.state, w.ledger)
    .filter((f) => f.clause === "latest-at-quiescence" && f.message.includes(C2))
    .map((f) => f.clause);
  return [...found, ...lost].sort();
}

const ALL = ["device:path", "device:unbound-local", "latest-at-quiescence"];

describe("a file moved into a folder in the reconcile in which its rule began", () => {
  test("the file, the one that waits for its path and the version are explained", () => {
    assert.deepEqual(reported(), []);
    assert.deepEqual(reported({ crash: true }), []);
    assert.deepEqual(reported({ restarted: true }), []);
  });

  for (const [name, shape] of [
    ["no reconcile", { reconcile: "none" }],
    ["the reconcile finished before the rule", { reconcile: "finished" }],
    ["it began after the move", { reconcile: "after move" }],
    ["another device's reconcile", { reconcile: "other device" }],
    ["a rule for another folder", { rule: "daily/" }],
    ["the rule has ended", { ended: true }],
    ["other bytes there", { bytes: C3 }],
    ["moved elsewhere", { to: OUT }],
    ["moved on from there", { on: true }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(reported(shape), ALL);
    });
  }

  test("still reported: a version the device had recorded before, which it owes the server", () => {
    assert.deepEqual(reported({ recorded: true }), ["latest-at-quiescence"]);
  });
});
