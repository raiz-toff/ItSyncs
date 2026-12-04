/**
 * FR-125 (seed 2730, device A): the device pulls file G for path Q. After it read Q free the user
 * moves another local file onto Q, the device records its write as started, and it crashes. It lost
 * its event list and never took the move in, so on restart the write finds the user's file there
 * and preserves it as a conflict copy of G. Still reported: the device did not crash after the move,
 * it took the move in, it had put G at Q before the move, and the copy names another file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { B, C2, C3, F, file, op, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/new.md");
const ELSEWHERE = path("notes/draft.md");
const RG = rev("RG");

interface Options {
  readonly crashes?: boolean;
  readonly takenIn?: boolean;
  readonly written?: boolean;
  readonly of?: typeof G;
}

function copied(options: Options = {}): string[] {
  const { crashes = true, takenIn = false, written = false, of = G } = options;
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  w.ledger.recordUserSave({
    device: B,
    path: ELSEWHERE,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: B, path: ELSEWHERE, contentHash: C3 });
  w.ledger.recordEditRecorded({
    device: B,
    operationId: op("OD"),
    contentHash: C3,
    target: { path: ELSEWHERE },
  });
  w.ledger.recordDelivery({ device: B, file: G, revision: RG, path: Q });
  if (written) {
    w.ledger.recordLocalWrite({ device: B, path: Q, contentHash: C2 });
    w.ledger.recordLocalMove({ device: B, fromPath: Q, toPath: path("z.md"), contentHash: C2 });
  }
  w.ledger.recordUserMove({ device: B, fromPath: ELSEWHERE, toPath: Q, leavesSyncedSet: false });
  if (takenIn) {
    w.ledger.recordPathOperationQueued({ device: B, files: [], queued: [op("OD")], kind: "move" });
  }
  if (crashes) {
    w.ledger.recordDeviceCrash({ device: B });
    w.ledger.judgeUnobserved(B);
    w.ledger.recordDeviceRestart(B);
    w.ledger.judgeUnobserved(B);
  }
  w.ledger.recordVaultRead({ device: B, path: Q, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: of,
    path: null,
    base: RG,
    contentHash: C3,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("a file moved onto the path just before the crash is found over the started write", () => {
  assert.deepEqual(copied(), []);
});

for (const [name, options] of [
  ["the device did not crash after the move", { crashes: false }],
  ["the device took the move in", { takenIn: true }],
  ["the device had already put the file at the path", { written: true }],
  ["the copy names another file", { of: F }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(copied(options), ["G3:conflicting-link"]);
  });
}
