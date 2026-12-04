/**
 * INV-1 and a conflict copy that took over the original's missing item after the user deleted the
 * original under the device's own selective-sync rule (seed 833 on device A; FR-045, FR-030,
 * owner decisions AC and C, seed 280). A delete event under a folder the device excludes records
 * no delete, so the device keeps the original's binding with a missing item at its path. The
 * device's conflict copy of that file is then acknowledged, and the copy's binding takes over the
 * original's missing item, at the original's path. The user's delete names the original's logical
 * file, not the copy's own, so the rule for a file deleted under the device's exclusion did not
 * see it, and the rule for an adopted copy deleted there asks for the copy's own path.
 *
 * Accepted now: the copy's missing item at the path where the user deleted, under the device's
 * rule, the logical file whose version the copy operation carried, while that logical file is not
 * there now.
 *
 * Still reported: a delete at a path no rule covered, a delete of another logical file at that
 * path, a later choice to download the copy again, and the user's file back at the path.
 */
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
  type Draft,
  file,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/a-copy.md");
const ELSEWHERE = path("archive/a.md");
const RG1 = rev("RG1");

interface Options {
  /** The folder A's rule excludes when the user deletes, or none. */
  readonly rule?: string | null;
  /** The user moved the original away first and deletes a new file saved at its path. */
  readonly otherFile?: boolean;
  readonly downloadAgain?: boolean;
  /** The user saves a file at the path again after the delete. */
  readonly savedAgain?: boolean;
}

/**
 * A saves C2 over F at P and sends it as a conflict copy, committed as G. A's rule excludes notes/,
 * and the user deletes the file at P: no delete is recorded and F's missing item stays at P. The
 * copy is acknowledged and G's binding takes over the missing item at P.
 */
function tookOver(options: Options = {}): World {
  const w = new World();
  const { ledger } = w;
  const rule = options.rule === undefined ? "notes/" : options.rule;
  ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.sendConflictCopy(A, "O3", C2, R1);
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  if (options.otherFile) {
    ledger.recordUserMove({ device: A, fromPath: P, toPath: ELSEWHERE, leavesSyncedSet: false });
    ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }
  if (rule !== null) ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  ledger.recordUserDelete({ device: A, path: P, localHash: options.otherFile ? C3 : C2 });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  // Decision C: the copy follows the original, so the server has it at the original's path.
  w.commit({ op: "OM", rev: "RG2", kind: "move", hash: C2, file: G, path: P });
  if (options.downloadAgain) ledger.recordDownloadAgainChoice({ device: A, file: G });
  if (options.savedAgain) {
    ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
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

function reported(w: World): void {
  assertFinding(ofCopy(w), "INV-1", "device:local-absent", /notes\/a\.md/);
}

describe("INV-1: a conflict copy that took over the missing item of a file deleted under the device's exclusion", () => {
  test("accepted: the copy's missing item where the user deleted the copied file (seed 833)", () => {
    assertClean(ofCopy(tookOver()));
  });
});

describe("INV-1 near misses: the copy's missing item with no such delete stays reported", () => {
  test("a delete at a path no rule of the device covers", () => {
    reported(tookOver({ rule: null }));
  });

  test("a delete of another logical file at that path", () => {
    reported(tookOver({ otherFile: true }));
  });

  test("the user asked to download the copy again after the delete", () => {
    reported(tookOver({ downloadAgain: true }));
  });

  test("the user saved a file at the path again after the delete", () => {
    reported(tookOver({ savedAgain: true }));
  });
});
