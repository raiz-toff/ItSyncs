/**
 * INV-1 and the user's delete of an adopted conflict copy under the device's own selective-sync
 * rule (seed 440 at 105 actions; FR-045, FR-030, owner decisions AA and AC). Once a device's
 * conflict copy is acknowledged its local file becomes the copy G, and the ledger keeps the user's
 * file at the copy's path under the original's logical file. A delete event under a folder the
 * device excludes records no delete, so the device keeps G's binding with a missing item and G
 * stays live on the server. The user's delete there names the original's logical file, not the
 * copy's, so the rule for a file deleted under the device's exclusion did not see it.
 *
 * Accepted now: the copy's missing item at the path the acknowledgement named, when the user
 * deleted there, after the acknowledgement and under the device's rule, the logical file whose
 * version the copy operation carried.
 *
 * Still reported: a delete with no rule over the path or a rule over another folder, a delete
 * before the copy was acknowledged, a copy another device's operation made, a later choice to
 * download the copy again, a later save of the user at the path, and the file gone with no
 * missing item.
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import type { TrueDevice } from "#src/invariants/types.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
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
const Q = path("copies/a-copy.md");
const RG1 = rev("RG1");

interface Options {
  /** The folder A's rule excludes when the user deletes, or none. */
  readonly rule?: string | null;
  /** The user deletes before the copy is acknowledged, at the path the file then has. */
  readonly deleteBeforeAck?: boolean;
  /** Which device sent the conflict copy the server committed as G. */
  readonly copyBy?: typeof A | typeof B;
  readonly downloadAgain?: boolean;
  readonly savedAgain?: boolean;
  readonly missingItem?: boolean;
}

/**
 * A saves C2 over F and sends it as a conflict copy, committed as G at Q; A's local file moves to
 * Q and becomes G. The user deletes it there. A keeps G bound at Q and reports it missing.
 */
function adoptedThenDeleted(options: Options = {}): World {
  const w = new World();
  const { ledger } = w;
  const sender = options.copyBy ?? A;
  const rule = options.rule === undefined ? "copies/" : options.rule;
  ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  if (sender === B) {
    ledger.recordUserSave({
      device: B,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
  }
  w.sendConflictCopy(sender, "O3", C2, R1);
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(sender, "O3", "conflict-copy", "conflict-copy", {
    base: R1,
    hash: C2,
    revisions: [RG1],
  });
  if (rule !== null) ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  if (options.deleteBeforeAck) ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  w.acknowledge(sender, "O3", "conflict-copy", RG1, C2);
  if (!options.deleteBeforeAck) {
    ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
    ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
  }
  if (options.downloadAgain) ledger.recordDownloadAgainChoice({ device: A, file: G });
  if (options.savedAgain) {
    ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }
  const a: Draft<TrueDevice> = w.dev(A);
  a.files = a.files.filter((f) => f.path !== Q);
  a.bindings.push({ file: G, path: Q, baseHash: C2 });
  if (options.missingItem ?? true) {
    a.items.push({ kind: "missing", path: Q, file: G, contentHash: null });
  }
  const b = w.dev(B);
  b.files.push({ path: Q, contentHash: C2 });
  b.bindings.push({ file: G, path: Q, baseHash: C2 });
  return w;
}

/** Only what INV-1 says of the copy on A: the original F is not this test's subject. */
function ofCopy(w: World) {
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes(G),
  );
}

function reported(w: World): void {
  assertFinding(ofCopy(w), "INV-1", "device:local-absent", /copies\/a-copy\.md/);
}

describe("INV-1: an adopted conflict copy the user deleted under the device's exclusion", () => {
  test("accepted: the copy's missing item after the user's delete at its path (seed 440)", () => {
    assertClean(ofCopy(adoptedThenDeleted()));
  });
});

describe("INV-1 near misses: the copy's missing item with no such delete stays reported", () => {
  test("a delete at a path no rule of the device covers", () => {
    reported(adoptedThenDeleted({ rule: null }));
  });

  test("a rule over another folder", () => {
    reported(adoptedThenDeleted({ rule: "archive/" }));
  });

  test("a delete of that logical file before the copy was acknowledged", () => {
    reported(adoptedThenDeleted({ rule: "notes/", deleteBeforeAck: true }));
  });

  test("a copy another device's operation made", () => {
    reported(adoptedThenDeleted({ copyBy: B }));
  });

  test("the user asked to download the copy again and it is not there", () => {
    reported(adoptedThenDeleted({ downloadAgain: true }));
  });

  test("the user saved a file at the copy's path again", () => {
    reported(adoptedThenDeleted({ savedAgain: true }));
  });

  test("the copy's file gone with no missing item", () => {
    reported(adoptedThenDeleted({ missingItem: false }));
  });
});
