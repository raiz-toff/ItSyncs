/**
 * INV-1 and a conflict copy that took over the missing item of a file deleted under the device's
 * exclusion, when a later save at that path belongs to a different logical file (seed 833 on
 * device A). The later save counts as the user refilling the path only when it is of the carried
 * logical file, or when a local file still stands at the path. A new file the user saved there and
 * the device then displaced to another path does not.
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
const DISPLACED = path("notes/a (conflict).md");
const RG1 = rev("RG1");

interface Options {
  /** The user's new file saved at the path after the delete, then displaced to another path. */
  readonly displaced?: boolean;
  /** The new file still stands at the path. */
  readonly standing?: boolean;
}

function tookOver(options: Options = {}): World {
  const w = new World();
  const { ledger } = w;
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
  ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
  ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.commit({ op: "OM", rev: "RG2", kind: "move", hash: C2, file: G, path: P });
  if (options.displaced || options.standing) {
    ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }
  if (options.displaced) {
    ledger.recordUserMove({ device: A, fromPath: P, toPath: DISPLACED, leavesSyncedSet: false });
  }
  const a: Draft<TrueDevice> = w.dev(A);
  a.files = a.files.filter((f) => f.path !== P);
  a.bindings = a.bindings.filter((b) => b.path !== P);
  a.bindings.push({ file: G, path: P, baseHash: C2 });
  a.items.push({ kind: "missing", path: P, file: G, contentHash: null });
  return w;
}

function ofCopy(w: World) {
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes(G),
  );
}

describe("INV-1: a later save at the path of another logical file does not refill it", () => {
  test("accepted: the user's new file saved at the path and displaced elsewhere (seed 833)", () => {
    assertClean(ofCopy(tookOver({ displaced: true })));
  });
});

describe("INV-1 near misses: a later save that does refill the path stays reported", () => {
  test("a new file the user saved at the path still stands there", () => {
    assertFinding(
      ofCopy(tookOver({ standing: true })),
      "INV-1",
      "device:local-absent",
      /notes\/a\.md/,
    );
  });
});
