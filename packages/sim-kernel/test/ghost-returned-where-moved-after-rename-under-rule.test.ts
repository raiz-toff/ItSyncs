/**
 * FR-119 with decisions I, F2 and BE (seed 5150, device C): as for a file saved where the missing file
 * left under the device's own rule (seed 5520), but the server has since moved that file to Q, so A's
 * binding and missing item are there, and the user moves a file onto Q while A is down. A takes it for
 * F returning and sends it as F's edit. Still a new file: no delivery named Q.
 *
 * INV-11: what left the path holds a save the server got only as the new file's create, so the edit of F
 * goes on from F's own content, which the base holds. A base holding other content is reported, and so
 * is the content the server holds on the other file as a base of F.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C1, C2, C3, C4, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const N = path("notes/n.md");
const Q = path("daily/q.md");
const OTHER = path("todo.md");
const G = file("G");

function save(w: World, at: typeof P, contentHash: typeof C1, over: typeof C1 | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash,
    derivedFromHash: over,
    priorLocalHash: over,
  });
}

/** The whole shape, up to the edit's commit on `base`: what each rule says of it. */
function run({ delivered = true, base = "RM" } = {}): { returned: boolean; clauses: string[] } {
  const w = new World();
  const { ledger } = w;
  const cause = ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
  save(w, P, C2, C1);
  ledger.recordUserMove({
    device: A,
    fromPath: P,
    toPath: N,
    leavesSyncedSet: true,
    localHash: C2,
  });
  ledger.noteMissingItem(A, F, P);
  ledger.endCause(cause);
  ledger.stamp();
  ledger.recordVaultRead({ device: A, path: N, contentHash: C2 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: N },
  });
  ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: N,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  if (delivered) ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: Q });
  ledger.noteMissingItem(A, F, Q);
  ledger.recordDeviceCrash({ device: A });
  ledger.judgeUnobserved(A);
  save(w, OTHER, C4, null);
  ledger.recordUserMove({ device: A, fromPath: OTHER, toPath: Q, leavesSyncedSet: false });
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  const returned = ledger.noteMissingFileReturned(A, F);
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: N });
  w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C2);
  if (base === "RX") {
    w.commit({ op: "OX", rev: "RX", kind: "edit", hash: C3, path: Q, origin: "web" });
  }
  ledger.recordVaultRead({ device: A, path: Q, contentHash: C4 });
  ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: rev(base),
    contentHash: C4,
  });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C4, path: Q });
  w.decide(A, "OE", "edit", "committed", {
    base: rev(base),
    hash: C4,
    revisions: [rev("RE")],
  });
  const findings = [...ledger.identity.findings, ...checkInv11(w.state, w.ledger)];
  const clauses = findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
  return { returned, clauses };
}

test("seed 5150: the moved file is the missing file returning, and its edit goes on from F's content", () => {
  assert.deepEqual(run(), { returned: true, clauses: [] });
});

test("near miss: no delivery named the path of the device's item", () => {
  const { returned, clauses } = run({ delivered: false });
  assert.equal(returned, false);
  assert.ok(clauses.includes("G3:conflicting-link"));
});

test("near miss: a base holding other content is still reported", () => {
  assert.deepEqual(run({ base: "RX" }).clauses, ["base-content"]);
});

test("near miss: a base on the other file, holding the save itself, is still reported", () => {
  assert.ok(run({ base: "RG" }).clauses.length > 0);
});
