/**
 * FR-030 with decisions F, F2 and AA (seed 5189, device C). A's edit of F ended as conflict copy G, which
 * A adopted at Q; F's own file was written at P again. The ledger keeps both local files under F's
 * logical file, at two paths.
 *
 * While A is down the user moves the copy from Q and saves a new file there: for A, which binds Q to G,
 * it is G's file saved over, though F's own file stands at P. Still a new file: no copy was acknowledged
 * to A, A took the move in, and the file at P is a version of the copy too.
 *
 * And the other way round: the user removes F's own file unseen, A reports F missing at P, and A's
 * startup scan takes a file saved at P for F's, though the adopted copy stands where A itself moved it
 * on from the path the ledger knows. Still a new file: A wrote F elsewhere since, or took the delete in.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const ELSEWHERE = path("daily/z.md");
const ON = path("notes/a-copy-2.md");
const RG1 = rev("RG1");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function move(w: World, fromPath: typeof P, toPath: typeof P): void {
  w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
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

/** F's edit C2 became copy G, adopted at Q; F's own file C3 stands at P. */
function adopted(acknowledged = true): World {
  const w = new World();
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  if (acknowledged) w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  return w;
}

function sendEdit(
  w: World,
  target: typeof F,
  base: typeof R1,
  at: typeof P,
  hash: typeof C1,
): string[] {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: target,
    path: null,
    base,
    contentHash: hash,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

interface Saved {
  readonly acknowledged?: boolean;
  readonly takenIn?: boolean;
}

function savedWhereCopyLeft({ acknowledged = true, takenIn = false }: Saved = {}): {
  w: World;
  clauses: string[];
} {
  const w = adopted(acknowledged);
  crash(w);
  move(w, Q, ELSEWHERE);
  if (takenIn) {
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [F, G],
      queued: [],
      kind: "move",
      toPaths: [ELSEWHERE],
    });
  }
  save(w, Q, C4, null);
  // The ledger then has the logical file where its own file is.
  save(w, P, C1, C3);
  restart(w);
  return { w, clauses: sendEdit(w, G, RG1, Q, C4) };
}

test("seed 5189: a file saved where the adopted copy left unseen continues the copy", () => {
  const { w, clauses } = savedWhereCopyLeft();
  assert.deepEqual(clauses, []);
  const { identity } = w.ledger;
  assert.equal(identity.pathOf(identity.linkOf(F) as never, A), P, "F's own file stays at P");
});

for (const [name, options] of [
  ["no copy was acknowledged to the device", { acknowledged: false }],
  ["the device took the move in", { takenIn: true }],
] as [string, Saved][]) {
  test(`near miss: ${name}`, () => {
    assert.deepEqual(savedWhereCopyLeft(options).clauses, ["G3:conflicting-link"]);
  });
}

/** F's own file left P unseen and is missing there; A itself has moved the copy on to ON. */
function returned({ own = false, takenIn = false } = {}): { w: World; returned: boolean } {
  const w = adopted();
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  if (takenIn) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
  }
  save(w, Q, C4, C2);
  restart(w);
  w.ledger.noteMissingItem(A, F, P);
  w.ledger.recordLocalMove({ device: A, fromPath: Q, toPath: ON, contentHash: C4 });
  if (own) {
    w.commit({ op: "OM", rev: "R3", kind: "move", hash: C3, path: ELSEWHERE, origin: "web" });
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R3"), path: ELSEWHERE });
    w.ledger.recordLocalWrite({ device: A, path: ELSEWHERE, contentHash: C3 });
  }
  crash(w);
  save(w, P, C1, null);
  restart(w);
  return { w, returned: w.ledger.noteMissingFileReturned(A, F) };
}

test("seed 5189: the original returns while its adopted copy stands where the device moved it", () => {
  const { w, returned: back } = returned();
  assert.equal(back, true);
  assert.deepEqual(sendEdit(w, F, rev("R2"), P, C1), []);
});

for (const [name, options] of [
  ["the device wrote the original elsewhere since", { own: true }],
  ["the device took the original's delete in", { takenIn: true }],
] as [string, { own?: boolean; takenIn?: boolean }][]) {
  test(`near miss: ${name}`, () => {
    const { w, returned: back } = returned(options);
    assert.equal(back, false);
    assert.deepEqual(sendEdit(w, F, rev("R2"), P, C1), ["G3:conflicting-link"]);
  });
}
