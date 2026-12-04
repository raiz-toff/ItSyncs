/**
 * Decision F2 for the device's own move (FR-119; seed 5658, high-sequence, device C; seed 4319, mixed-version, device A; decided under the
 * owner's delegation). Device A pulls a move of F, moves F's local file, and crashes before the
 * commit that follows is durable. While A is down the user saves in the moved file and saves a new
 * file at the old path. After the restart A still binds the old path to F: it records the bytes
 * there as F's edit and the file at the new path as a create. Nothing is lost, and the ledger judges
 * both as the device's records do.
 *
 * Only on the harness's own records. Still a conflicting link: a commit that reached the store
 * before the crash, a binding ended, no move delivered, a move the true store does not hold, no
 * crash, either save made outside the down time, a moved file nobody saved, other bytes read at the
 * old path first, and a file the device recorded as a create.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, Seq, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, C4, E1, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("daily/a.md");
const G = path("notes/elsewhere.md");
const X = path("notes/x.md");

interface Options {
  readonly committed?: boolean;
  readonly ended?: boolean;
  readonly delivered?: boolean;
  readonly deliveredTo?: VaultPath;
  readonly crashed?: boolean;
  readonly newSave?: "down" | "up" | "after-restart";
  readonly movedSave?: "down" | "up" | "none" | "replaced";
  readonly otherRead?: boolean;
  readonly queued?: boolean;
}

/** The user saves `contentHash` at `at` on A. */
function save(w: World, at: VaultPath, contentHash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/** The web moves F from `from` to `to`, and A's own move of the local file follows it. */
function pulledMove(w: World, name: string, to: VaultPath, seq: bigint, deliver = true): void {
  w.commit({ op: `O-${name}`, rev: name, kind: "move", hash: C1, path: to, origin: "web" });
  if (!deliver) return;
  w.ledger.recordEntryDelivered({
    device: A,
    epoch: E1,
    seq: seq as Seq,
    kind: "move",
    file: F,
    revision: rev(name),
    path: to,
  });
}

/**
 * Seed 4319: F has moved away and back over the path of a queued create whose file the user took
 * away, so A's later move of F gives the path back that earlier file's leaving.
 */
function overQueuedCreate(w: World): void {
  pulledMove(w, "R2", Q, 98n);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C1 });
  w.ledger.noteDeviceCommit(A);
  save(w, P, C4, null);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C4 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OQ"),
    contentHash: C4,
    target: { path: P },
  });
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C4 });
  w.ledger.recordPathOperationQueued({
    device: A,
    kind: "delete",
    files: [],
    queued: [op("OQ")],
  });
  pulledMove(w, "R3", P, 99n);
  w.ledger.recordLocalMove({ device: A, fromPath: Q, toPath: P, contentHash: C1 });
  w.ledger.noteDeviceCommit(A);
}

function run(
  {
    committed = false,
    ended = false,
    delivered = true,
    deliveredTo = Q,
    crashed = true,
    newSave = "down",
    movedSave = "down",
    otherRead = false,
    queued = false,
  }: Options = {},
  before: (w: World) => void = () => {},
): World {
  const w = new World();
  before(w);
  pulledMove(w, "RM", deliveredTo, 101n, delivered);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C1 });
  if (committed) w.ledger.noteDeviceCommit(A);
  if (ended) w.ledger.noteBindingEnded(A, F);
  if (newSave === "up") save(w, P, C2, null);
  if (movedSave === "up") save(w, Q, C3, C1);
  if (crashed) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  if (newSave === "down") save(w, P, C2, null);
  if (movedSave === "down") save(w, Q, C3, C1);
  if (movedSave === "replaced") {
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C1 });
    w.ledger.recordUserMove({ device: A, fromPath: X, toPath: Q, leavesSyncedSet: false });
    save(w, Q, C3, C4);
  }
  if (crashed) {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }
  if (newSave === "after-restart") save(w, P, C2, null);
  if (otherRead) w.ledger.recordVaultRead({ device: A, path: P, contentHash: C4 });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  if (queued) {
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC0"),
      contentHash: C2,
      target: { path: P },
    });
  }
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: rev("R1"),
    contentHash: C2,
  });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

test("seed 5658: the file saved at the old path is the bound file, and the moved one a new file", () => {
  const w = run();
  assert.deepEqual(clauses(w), []);
  const { identity } = w.ledger;
  assert.equal(identity.pathOf(identity.linkOf(F) as never, A), P);
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C3 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C3,
    target: { path: Q },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: Q,
    base: null,
    contentHash: C3,
  });
  w.commit({
    op: "OC",
    rev: "RC",
    kind: "create",
    hash: C3,
    file: "file-of-the-moved-one" as never,
    path: Q,
  });
  w.commit({ op: "OE", rev: "RV", kind: "edit", hash: C2, path: Q });
  assert.deepEqual(clauses(w), []);
  assert.equal(identity.explanationOf(rev("RC")) !== null, true);
  assert.equal(identity.explanationOf(rev("RV")), "device-operation");
});

test("seed 4319: the old path had a queued create's file the user took away before F came back to it", () => {
  const w = run({}, overQueuedCreate);
  assert.deepEqual(clauses(w), []);
  assert.equal(w.ledger.identity.pathOf(w.ledger.identity.linkOf(F) as never, A), P);
});

/** Another file of the user's, which A knows. */
function another(w: World): void {
  save(w, X, C4, null);
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C4 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OX"),
    contentHash: C4,
    target: { path: X },
  });
}

test("user-choices seed 875: the user replaced the moved file by another one while down, and saved that", () => {
  const w = run({ movedSave: "replaced" }, another);
  assert.deepEqual(clauses(w), []);
  assert.equal(w.ledger.identity.pathOf(w.ledger.identity.linkOf(F) as never, A), P);
});

test("user-choices seed 875: still reported: the same with a commit before the crash, or no crash", () => {
  for (const shape of [{ committed: true }, { crashed: false }]) {
    const w = run({ movedSave: "replaced", ...shape }, another);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  }
});

test("seed 4319: still reported: the same when a commit reached the store before the crash", () => {
  assert.deepEqual(clauses(run({ committed: true }, overQueuedCreate)), ["G3:conflicting-link"]);
});

test("seed 4319: still reported: the same when the moved file was not saved", () => {
  assert.deepEqual(clauses(run({ movedSave: "none" }, overQueuedCreate)), ["G3:conflicting-link"]);
});

for (const [name, options] of [
  ["a commit reached the store between the move and the crash", { committed: true }],
  ["the device durably ended the binding", { ended: true }],
  ["no move of the file was delivered", { delivered: false }],
  ["the delivered move names another path", { deliveredTo: G }],
  ["the device did not crash", { crashed: false }],
  ["the new file was saved before the crash", { newSave: "up" }],
  ["the new file was saved after the restart", { newSave: "after-restart" }],
  ["the moved file was saved before the crash", { movedSave: "up" }],
  ["the moved file was not saved: it holds the moved bytes", { movedSave: "none" }],
  ["the device read other bytes at the old path first", { otherRead: true }],
  ["the device recorded the new file as a create", { queued: true }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(clauses(run(options)), ["G3:conflicting-link"]);
  });
}

interface SavedUp {
  readonly applied?: bigint | null;
  readonly held?: boolean;
  readonly readUp?: boolean;
  readonly saves?: "up-and-down" | "up" | "up-and-after-restart";
  readonly committed?: boolean;
  readonly crashed?: boolean;
}

/**
 * Seed 2453 (mixed, device B): one response brought a move of F to Q and a later move of F on to G.
 * A carried out the first, the user saved a new file at the old path, A crashed, and the user saved
 * that file again and the moved one while A was down.
 */
function runSavedUp({
  applied = 101n,
  held = true,
  readUp = false,
  saves = "up-and-down",
  committed = false,
  crashed = true,
}: SavedUp = {}): string[] {
  const w = new World();
  pulledMove(w, "RM", held ? Q : path("notes/other.md"), 101n);
  pulledMove(w, "RN", G, 102n);
  if (applied !== null) {
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: applied as Seq });
  }
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C1 });
  if (committed) w.ledger.noteDeviceCommit(A);
  save(w, P, C2, null);
  if (readUp) w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  if (crashed) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  if (saves === "up-and-down") save(w, P, C4, C2);
  save(w, Q, C3, C1);
  if (crashed) {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }
  if (saves === "up-and-after-restart") save(w, P, C4, C2);
  const contentHash = saves === "up" ? C2 : C4;
  w.ledger.recordVaultRead({ device: A, path: P, contentHash });
  const item = { device: A, operationId: op("OE"), contentHash };
  w.ledger.recordEditRecorded({ ...item, target: { file: F } });
  w.ledger.recordOperationSent({ ...item, kind: "edit", file: F, path: P, base: rev("R1") });
  return clauses(w);
}

test("seed 2453: the new file first saved before the crash, unread, and again while down", () => {
  assert.deepEqual(runSavedUp(), []);
});

for (const [name, options] of [
  ["the device applied a later entry that names another path", { applied: 102n }],
  ["the device applied no entry", { applied: null }],
  ["the applied entry names another path", { held: false }],
  ["the device read the new file before the crash", { readUp: true }],
  ["the new file was not saved again while the device was down", { saves: "up" }],
  ["the new file was saved again only after the restart", { saves: "up-and-after-restart" }],
  ["a commit reached the store between the move and the crash", { committed: true }],
  ["the device did not crash", { crashed: false }],
] as [string, SavedUp][]) {
  test(`still reported, saved before the crash: ${name}`, () => {
    assert.deepEqual(runSavedUp(options), ["G3:conflicting-link"]);
  });
}
