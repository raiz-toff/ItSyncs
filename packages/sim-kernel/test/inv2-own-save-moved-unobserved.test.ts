/**
 * INV-2 and INV-10 and a save whose local file an unobserved move put where another file had been
 * (seed 2229 at 78 actions, device B). A's save is committed as the file G. While A is down the user
 * deletes F and moves G's local file to F's path, so A sends those bytes as work of F (decision F2).
 * The server answers that the bytes are already present and names G's own revision: the same bytes of
 * the same save, where the server had them. Nothing is lost, though G is no copy of F.
 *
 * Still reported: a result that names another user's revision with equal bytes, G's revision no
 * longer retained, and its bytes unreadable.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv2, checkInv10 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const H = file("H");
const Q = path("notes/own.md");
const X = path("notes/other.md");

/** `device` saves C2 as a new file at `at`, committed as `id`. */
function created(w: World, device: typeof A, at: typeof P, id: typeof G, name: string): void {
  w.ledger.recordUserSave({
    device,
    path: at,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device, path: at, contentHash: C2 });
  w.ledger.recordOperationSent({
    device,
    operationId: op(`O-${name}`),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: `O-${name}`, rev: name, kind: "create", hash: C2, file: id, path: at });
  w.acknowledge(device, `O-${name}`, "committed", rev(name), C2);
}

/** A's G is moved unobserved onto F's path; the server answers F's copy operation with `named`. */
function world(named: "RG" | "RH" = "RG"): World {
  const w = new World();
  const { ledger } = w;
  created(w, A, Q, G, "RG");
  created(w, B, X, H, "RH");
  ledger.recordDeviceCrash({ device: A });
  ledger.judgeUnobserved(A);
  ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  const read = ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.decide(A, "OC", "conflict-copy", "already-present", { base: R1, hash: C2 });
  w.acknowledge(A, "OC", "already-present", rev(named), C2);
  ledger.recordDivergedVersion({
    device: A,
    version: read.version,
    contentHash: C2,
    cause: "stale",
  });
  w.state.quiescent = true;
  return w;
}

const inv2 = (w: World) =>
  checkInv2(w.state, w.ledger).filter((f) => f.clause === "acknowledged-hash");
const inv10 = (w: World) =>
  checkInv10(w.state, w.ledger).filter((f) => f.clause === "diverged-version");

describe("INV-2, INV-10: the same bytes of the same save, where the server has them", () => {
  test("seed 2229: the result names the revision that holds the save", () => {
    const w = world();
    assert.deepEqual(inv2(w), []);
    assert.deepEqual(inv10(w), []);
  });

  test("near miss: the result names another user's revision with equal bytes", () => {
    assert.ok(inv2(world("RH")).some((f) => f.message.includes("OC")));
  });

  test("near miss: the revision is no longer retained", () => {
    const w = world();
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.file !== G);
    assert.ok(inv2(w).some((f) => f.message.includes("OC")));
    assert.equal(inv10(w).length, 1);
  });

  test("near miss: the revision's blob cannot be read", () => {
    const w = world();
    for (const blob of w.state.server.blobs) if (blob.contentHash === C2) blob.readable = false;
    assert.ok(inv2(w).some((f) => f.message.includes("OC")));
    assert.equal(inv10(w).length, 1);
  });
});
