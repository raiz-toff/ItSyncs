/**
 * Decision F with FR-066 (seeds 2578 and 1306). The user moved a file away while the device was down.
 * The ledger has the file the user then starts at that path continue the one that left, because the
 * device still binds the path to it. Here the device then ran a cold-start reconcile, which removes
 * every binding it had, and was told the file is at another path. It binds nothing at the old path, so
 * it sends the user's new file there as a create.
 *
 * Still reported: the same create with no reconcile, with one begun before the file left or another
 * device's, when the reconcile was told nothing of the file before the save, when it was told the file
 * is at this very path, and the same content sent as an edit of another file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const ELSEWHERE = path("archive/b.md");
const G = file("G");

interface Options {
  readonly reconcile?: "after" | "before" | "none";
  readonly by?: DeviceId;
  readonly told?: VaultPath | null;
  readonly toldAfterSave?: boolean;
  readonly savedAgain?: boolean;
  readonly sentAs?: "create" | "edit";
}

function world(options: Options = {}): World {
  const { reconcile = "after", by = A, told = ELSEWHERE, sentAs = "create" } = options;
  const w = new World();
  const { ledger } = w;
  if (reconcile === "before") ledger.recordReconcileStarted(by);
  ledger.recordDeviceCrash({ device: A });
  ledger.judgeUnobserved(A);
  ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  if (told === ELSEWHERE) {
    w.commit({ op: "OM", rev: "R2", kind: "move", hash: C1, path: ELSEWHERE });
  }
  if (reconcile === "after") ledger.recordReconcileStarted(by);
  const deliver = () => {
    if (told === null) return;
    const revision = told === ELSEWHERE ? rev("R2") : rev("R1");
    ledger.recordDelivery({ device: A, file: F, revision, path: told });
  };
  const save = (contentHash: typeof C2, from: typeof C2 | null) =>
    ledger.recordUserSave({
      device: A,
      path: P,
      contentHash,
      derivedFromHash: from,
      priorLocalHash: from,
    });
  if (!options.toldAfterSave) deliver();
  save(C2, null);
  if (options.savedAgain) save(C3, C2);
  if (options.toldAfterSave) deliver();
  // The device writes the file where the server has it, which is not where the new file stands.
  if (told === ELSEWHERE) ledger.recordLocalWrite({ device: A, path: ELSEWHERE, contentHash: C1 });
  const contentHash = options.savedAgain ? C3 : C2;
  ledger.recordVaultRead({ device: A, path: P, contentHash });
  ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: sentAs,
    file: sentAs === "create" ? null : G,
    path: sentAs === "create" ? P : null,
    base: sentAs === "create" ? null : rev("RG"),
    contentHash,
  });
  if (sentAs === "create") {
    w.commit({ op: "OC", rev: "RC", kind: "create", hash: contentHash, file: G, path: P });
  }
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("a file started where a file left unobserved, once a reconcile bound that file elsewhere", () => {
  test("seed 2578: its create is the new file's", () => {
    const w = world();
    assert.deepEqual(clauses(w), []);
    assert.equal(w.ledger.identity.explanationOf(rev("RC")), "device-operation");
  });

  test("and so is a create of a later save over it", () => {
    assert.deepEqual(clauses(world({ savedAgain: true })), []);
  });

  const nearMisses: [string, Options][] = [
    ["no reconcile", { reconcile: "none" }],
    ["the reconcile began before the file left", { reconcile: "before" }],
    ["another device's reconcile", { by: B }],
    ["it was told nothing of the file before the save", { toldAfterSave: true }],
    ["the same content sent as an edit of another file", { sentAs: "edit" }],
  ];
  for (const [name, options] of nearMisses) {
    test(`still reported: ${name}`, () => {
      assert.notDeepEqual(clauses(world(options)), []);
    });
  }

  test("still reported: it was told the file is at this very path", () => {
    const w = world({ told: P });
    assert.equal(w.ledger.identity.explanationOf(rev("RC")), null);
  });
});
