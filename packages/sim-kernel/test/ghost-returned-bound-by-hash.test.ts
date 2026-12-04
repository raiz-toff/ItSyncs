/**
 * FR-067 with FR-119 and decision F2 (SP-128; seed 4956, device A). The server moved F from P to Z and
 * then got G at P with F's very bytes. A's reconcile finds its own copy of F at P, binds it by its bytes
 * to G and fetches nothing, so the ledger keeps A's local file under F's logical file. The user moves
 * that file away unseen, A reports G missing at P, and A's startup scan takes a file moved onto P while
 * it was down for G returning: what A sends as an edit of G is right.
 *
 * Still a new file: A checked no bytes there in the reconcile, the reconcile never finished, it began
 * before G was there, G stood at another path or held other bytes, the user saved over the file before
 * it left, A took the move in, and the new file came while A ran.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Z = path("daily/z.md");
const N = path("notes/n.md");
const OTHER = path("todo.md");

interface Options {
  readonly checked?: boolean;
  readonly finished?: boolean;
  readonly late?: boolean;
  readonly at?: typeof P;
  readonly hash?: typeof C1;
  readonly savedOver?: boolean;
  readonly takenIn?: boolean;
  readonly whileUp?: boolean;
}

function run(options: Options = {}): { returned: boolean; clauses: string[] } {
  const { checked = true, finished = true, late = false, at = P, hash = C1 } = options;
  const { savedOver = false, takenIn = false, whileUp = false } = options;
  const w = new World();
  const { ledger } = w;
  const newFile = (): void => {
    w.commit({ op: "OG", rev: "G1", kind: "create", hash, file: G, path: at, origin: "web" });
  };
  w.commit({ op: "OM", rev: "R2", kind: "move", hash: C1, path: Z, origin: "web" });
  if (!late) newFile();
  ledger.recordReconcileStarted(A);
  if (checked) ledger.recordVaultHash({ device: A, path: P, contentHash: C1 });
  if (late) newFile();
  if (finished) ledger.recordReconcileFinished(A);
  if (savedOver) {
    ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
  }
  ledger.recordDeviceCrash({ device: A });
  ledger.judgeUnobserved(A);
  ledger.recordUserMove({ device: A, fromPath: P, toPath: N, leavesSyncedSet: false });
  if (takenIn) {
    ledger.recordPathOperationQueued({
      device: A,
      files: [F, G],
      queued: [],
      kind: "move",
      toPaths: [N],
    });
  }
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  // The device fetches F's own file where the server has it.
  ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: Z });
  ledger.recordLocalWrite({ device: A, path: Z, contentHash: C1 });
  ledger.noteMissingItem(A, G, P);
  if (!whileUp) ledger.recordDeviceCrash({ device: A });
  if (!whileUp) ledger.judgeUnobserved(A);
  ledger.recordUserSave({
    device: A,
    path: OTHER,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  ledger.recordUserMove({ device: A, fromPath: OTHER, toPath: P, leavesSyncedSet: false });
  if (!whileUp) ledger.recordDeviceRestart(A);
  if (!whileUp) ledger.judgeUnobserved(A);
  const returned = ledger.noteMissingFileReturned(A, G);
  ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: null,
    base: rev("G1"),
    contentHash: C2,
  });
  const findings = ledger.identity.findings.filter((f) => f.message.includes("OE"));
  return { returned, clauses: findings.map((f) => f.clause) };
}

test("seed 4956: the file is the one A bound there by its bytes, returning", () => {
  assert.deepEqual(run(), { returned: true, clauses: [] });
});

for (const [name, options] of [
  ["the reconcile checked no bytes there", { checked: false }],
  ["the reconcile never finished", { finished: false }],
  ["the new server file came after the check", { late: true }],
  ["the new server file is at another path", { at: path("daily/other.md") }],
  ["the new server file holds other bytes", { hash: C3 }],
  ["the user saved over the file before it left", { savedOver: true }],
  ["the device took the move in", { takenIn: true }],
  ["the new file came while the device ran (decision AA)", { whileUp: true }],
] as [string, Options][]) {
  test(`near miss: ${name}`, () => {
    assert.deepEqual(run(options), { returned: false, clauses: ["G3:conflicting-link"] });
  });
}
