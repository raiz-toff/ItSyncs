/**
 * FR-119 with decisions I, AA and BE (seed 5520, device B). While A's own rule covers F's path P the
 * user renames F away from it, outside the synced set: A records no operation and reports F missing at
 * P. The rule ends and A queues the renamed local file as a create: for A it is a new file, though the
 * ledger keeps it under F's logical file. Down later, the user saves a new file at P; A's startup scan
 * takes it for F returning, and what A sends as an edit of F is right.
 *
 * Still a new file: no rule covered the rename, A reported no file missing there, A never queued the
 * renamed file as a create, or queued another file, F's logical file stands in another local file too,
 * and the new file was saved while A ran.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const N = path("notes/n.md");
const MOVED = path("daily/n.md");
const OTHER = path("todo.md");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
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

function queueCreate(w: World, at: typeof P, contentHash: typeof C1): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash,
    target: { path: at },
  });
}

interface Options {
  readonly rule?: boolean;
  readonly missing?: boolean;
  readonly created?: boolean | "other";
  readonly savedWhileUp?: boolean;
}

/** F renamed from P to N under the rule, saved over, and queued there as a create; then moved on. */
function renamed(options: Options = {}): World {
  const { rule = true, missing = true, created = true } = options;
  const w = new World();
  const cause = rule ? w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" }) : null;
  w.ledger.recordUserMove({
    device: A,
    fromPath: P,
    toPath: N,
    leavesSyncedSet: true,
    localHash: C1,
  });
  if (missing) w.ledger.noteMissingItem(A, F, P);
  save(w, N, C2, C1);
  if (cause !== null) w.ledger.endCause(cause);
  w.ledger.stamp();
  if (created === true) queueCreate(w, N, C2);
  if (created === "other") {
    save(w, OTHER, C3, null);
    queueCreate(w, OTHER, C3);
  }
  w.ledger.recordUserMove({ device: A, fromPath: N, toPath: MOVED, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({
    device: A,
    files: [F],
    queued: created === true ? [op("OC")] : [],
    kind: "move",
    toPaths: [MOVED],
  });
  return w;
}

function returnsAt(w: World, at: typeof P, savedWhileUp = false): boolean {
  if (!savedWhileUp) crash(w);
  save(w, at, C3, null);
  if (!savedWhileUp) restart(w);
  return w.ledger.noteMissingFileReturned(A, F);
}

function sendEdit(w: World, at: typeof P, hash: typeof C1): string[] {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: R1,
    contentHash: hash,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("seed 5520: the new file is the missing file returning, its old local file is a new file", () => {
  const w = renamed();
  assert.equal(returnsAt(w, P), true);
  assert.deepEqual(sendEdit(w, P, C3), []);
  const { identity } = w.ledger;
  assert.equal(identity.pathOf(identity.linkOf(F) as never, A), MOVED, "the renamed file stays");
});

for (const [name, options] of [
  ["no rule covered the rename", { rule: false }],
  ["the device never queued the renamed file as a create", { created: false }],
  ["the device queued another file as a create", { created: "other" }],
  ["the new file was saved while the device ran (decision AA)", { savedWhileUp: true }],
] as [string, Options][]) {
  test(`near miss: ${name}`, () => {
    const w = renamed(options);
    assert.equal(returnsAt(w, P, options.savedWhileUp), false);
    assert.deepEqual(sendEdit(w, P, C3), ["G3:conflicting-link"]);
  });
}

test("near miss: the device reported the file missing there only before the rename", () => {
  const w = new World();
  w.ledger.noteMissingItem(A, F, P);
  const cause = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
  w.ledger.recordUserMove({
    device: A,
    fromPath: P,
    toPath: N,
    leavesSyncedSet: true,
    localHash: C1,
  });
  w.ledger.recordPathOperationQueued({
    device: A,
    files: [F],
    queued: [],
    kind: "move",
    toPaths: [N],
  });
  w.ledger.endCause(cause);
  w.ledger.stamp();
  queueCreate(w, N, C1);
  assert.equal(returnsAt(w, P), false);
  assert.deepEqual(sendEdit(w, P, C3), ["G3:conflicting-link"]);
});

test("near miss: another local file of the missing file stands on the device", () => {
  const w = renamed();
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: OTHER, contentHash: C1 });
  assert.equal(returnsAt(w, P), false);
});
