/**
 * INV-1 and a conflict copy that took over the missing item of a file the user deleted under the
 * device's exclusion, when the device itself later wrote another server file at that path and the
 * user saved in that file (seed 1430 on device A; FR-045, FR-119, data-model 3.2 `localOrder`).
 * The save continues the file the device wrote there, so the deleted file has not returned: the
 * copy stays missing at the path, and the bytes there are the other file's. A save of a file the
 * device did not write there still refills the path.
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
  C4,
  type Draft,
  file,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const H = file("H");
const COPY = path("notes/a-copy.md");
const RG1 = rev("RG1");
const RH1 = rev("RH1");

interface Options {
  /** The device wrote the other server file at the path before the user's save; default true. */
  readonly written?: boolean;
  /** The device's write came before the user's delete, not after it. */
  readonly writtenBeforeDelete?: boolean;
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
  const rule = ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
  if (options.writtenBeforeDelete) {
    ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  }
  ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  // The rule ends, so it explains nothing of what follows by itself.
  ledger.endCause(rule);
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.commit({ op: "OM", rev: "RG2", kind: "move", hash: C2, file: G, path: P });
  // Another server file, made on the web at the same path once G's had moved on.
  w.commit({ op: "OH", rev: "RH1", kind: "create", hash: C3, file: H, path: P, origin: "web" });
  ledger.recordDelivery({ device: A, file: H, revision: RH1, path: P });
  if (options.written ?? !options.writtenBeforeDelete) {
    ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  }
  ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C4,
    derivedFromHash: C3,
    priorLocalHash: C3,
  });
  w.commit({ op: "OH2", rev: "RH2", kind: "edit", hash: C4, file: H, path: P });
  const a: Draft<TrueDevice> = w.dev(A);
  a.files = a.files.filter((f) => f.path !== P);
  a.files.push({ path: P, contentHash: C4 });
  a.bindings = a.bindings.filter((b) => b.path !== P);
  a.bindings.push({ file: G, path: P, baseHash: C2 });
  a.bindings.push({ file: H, path: P, baseHash: C4 });
  a.items.push({ kind: "missing", path: P, file: G, contentHash: null });
  return w;
}

function ofCopy(w: World) {
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes(G),
  );
}

describe("INV-1: a save in a file the device wrote at the path does not refill it", () => {
  test("accepted: the copy stays missing under the file the device wrote there (seed 1430)", () => {
    assertClean(ofCopy(tookOver()));
  });
});

describe("INV-1 near misses: the copy's missing item under another file stays reported", () => {
  test("the device wrote nothing at the path: the save there is the user's own file", () => {
    assertFinding(ofCopy(tookOver({ written: false })), "INV-1", "device:content", /file G holds/);
  });

  test("the device's write at the path came before the user's delete", () => {
    assertFinding(
      ofCopy(tookOver({ writtenBeforeDelete: true })),
      "INV-1",
      "device:content",
      /file G holds/,
    );
  });
});
