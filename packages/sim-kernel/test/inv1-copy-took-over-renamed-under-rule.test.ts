/**
 * INV-1 and a conflict copy that took over the missing item of a file the user renamed away under the
 * device's own rule (seed 4859 on device C; FR-045, FR-030, decisions BE and C). As for a delete under
 * the rule (seed 833): A's rule excludes notes/, the user renames F from P to N and A reports F missing
 * at P. A's conflict copy of F's earlier save is then acknowledged as G, which takes over the item at P.
 * The rule ends and A queues the renamed local file as a create. The user moves that file back to P and
 * deletes it there: A sends that delete for the create's own server file H, not for G.
 *
 * Still reported: no rule covered the rename, the file that came back was never deleted, A sent no delete
 * of H, A sent the delete for G, another file came to P and stayed, the user saved at P since, and a
 * later choice to download the copy again.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import type { TrueDevice } from "#src/invariants/types.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C2,
  C3,
  C4,
  type Draft,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const H = file("H");
const COPY = path("notes/a-copy.md");
const N = path("notes/n.md");
const OTHER = path("daily/o.md");
const RG1 = rev("RG1");

interface Options {
  readonly rule?: boolean;
  /** What the user did with the renamed file later: left it, or moved it back to P, and deleted it. */
  readonly back?: "no" | "moved" | "deleted";
  /** The server file A sent the user's delete for. */
  readonly sentDelete?: typeof G | null;
  /** Another file the user moved to P under the rule, and deleted there under it or not. */
  readonly other?: "deleted" | "stays" | null;
  readonly savedAgain?: boolean;
  /** The device moved what the user saved at P since away from it, to make room or as a copy. */
  readonly displaced?: boolean;
  readonly downloadAgain?: boolean;
}

function move(w: World, fromPath: typeof P, toPath: typeof P, leavesSyncedSet: boolean): void {
  w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet, localHash: C3 });
}

function save(w: World, at: typeof P, contentHash: typeof C1, over: typeof C1 | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash,
    derivedFromHash: over,
    priorLocalHash: over,
  });
}

function tookOver(options: Options = {}): World {
  const { rule = true, back = "no", sentDelete = H, other = null } = options;
  const w = new World();
  const { ledger } = w;
  save(w, P, C2, C1);
  w.sendConflictCopy(A, "O3", C2, R1);
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  save(w, P, C3, C2);
  const cause = rule ? ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" }) : null;
  move(w, P, N, true);
  ledger.noteMissingItem(A, file("F"), P);
  if (other !== null) {
    save(w, OTHER, C4, null);
    move(w, OTHER, P, true);
    if (other === "deleted") ledger.recordUserDelete({ device: A, path: P, localHash: C4 });
  }
  if (cause !== null) ledger.endCause(cause);
  ledger.stamp();
  ledger.recordVaultRead({ device: A, path: N, contentHash: C3 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C3,
    target: { path: N },
  });
  if (back !== "no") move(w, N, P, false);
  if (back === "deleted") ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: N,
    base: null,
    contentHash: C3,
  });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.commit({ op: "OC", rev: "RH1", kind: "create", hash: C3, file: H, path: N });
  w.acknowledge(A, "OC", "committed", rev("RH1"), C3);
  if (back === "deleted" && sentDelete !== null) {
    ledger.recordOperationSent({
      device: A,
      operationId: op("OD"),
      kind: "delete",
      file: sentDelete,
      path: null,
      base: sentDelete === H ? rev("RH1") : RG1,
      contentHash: null,
    });
  }
  w.commit({ op: "OM", rev: "RG2", kind: "move", hash: C2, file: G, path: P });
  if (options.downloadAgain) ledger.recordDownloadAgainChoice({ device: A, file: G });
  if (options.savedAgain) save(w, P, C4, null);
  if (options.displaced) {
    ledger.recordLocalMove({ device: A, fromPath: P, toPath: OTHER, contentHash: C4 });
  }
  const a: Draft<TrueDevice> = w.dev(A);
  a.files = a.files.filter((f) => f.path !== P);
  a.bindings = a.bindings.filter((b) => b.path !== P);
  a.bindings.push({ file: G, path: P, baseHash: C2 });
  a.items.push({ kind: "missing", path: P, file: G, contentHash: null });
  return w;
}

/** Only what INV-1 says of the copy on A. */
function ofCopy(w: World) {
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes(G),
  );
}

describe("INV-1: a conflict copy that took over the missing item of a file renamed away under the rule", () => {
  test("accepted: the rename alone", () => {
    assertClean(ofCopy(tookOver()));
  });

  test("accepted: another file the user saved there since, displaced again (user-choices seed 1420)", () => {
    assertClean(ofCopy(tookOver({ savedAgain: true, displaced: true })));
  });

  test("accepted: the renamed file came back and the user's delete of it went to its own file", () => {
    assertClean(ofCopy(tookOver({ back: "deleted" })));
  });

  test("accepted: another file was there only outside the synced set (seed 4859)", () => {
    assertClean(ofCopy(tookOver({ back: "deleted", other: "deleted" })));
  });
});

describe("near misses: still reported", () => {
  for (const [name, options] of [
    ["no rule covered the rename", { rule: false }],
    ["the renamed file came back and stays", { back: "moved" }],
    ["the device sent no delete of the create's file", { back: "deleted", sentDelete: null }],
    ["the device sent the delete for the copy", { back: "deleted", sentDelete: G }],
    ["another file came and stays", { other: "stays" }],
    ["the user saved there since", { savedAgain: true }],
    ["a later choice to download the copy again", { downloadAgain: true }],
  ] as [string, Options][]) {
    test(name, () => {
      const found = ofCopy(tookOver(options));
      assert.ok(found.length > 0);
      assertFinding(found, "INV-1", "device:local-absent", /notes\/a\.md/);
    });
  }
});
