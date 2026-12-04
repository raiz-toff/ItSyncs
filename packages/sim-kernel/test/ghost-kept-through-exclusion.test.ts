/**
 * Owner decision I (2026-11-23) with data-model 3.5, "Releasing an `excluded` record", in the
 * ledger (seed 738, high-sequence, 71 actions, device A; seed 68, high-sequence, device A).
 *
 * Seed 738: device A excludes `archive/`. Another device's move takes held file F to
 * `archive/a.md`; A applies the pulled move, so its local copy lies there and its syncing ends
 * (decision H). The server file is changed and then moved elsewhere. The folder is included again:
 * A fetches F by its ID where it now is, and the local file at `archive/a.md`, whose bytes are not
 * the revision A was last told of, "is never overwritten. It is recorded as the user's own new
 * file": A sends a create there, which makes a second server file for the same logical file.
 *
 * Seed 68: under the rule the user deletes the local file at a path and moves another file onto
 * it; after the folder is included again the device sends the file standing there as a create.
 *
 * Still reported: the same create when no rule ever covered the path, when a rule still covers
 * it, when the rule was another device's, when the file came to the path after the rule ended,
 * when a machine put it there with no pulled move behind it, when the file's server file is still
 * live at that very path, and a second create for the same file after one release.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, FileId } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const X = path("archive/a.md");
const Y = path("notes/b.md");
const G = file("G");
const G2 = file("G2");
const H = file("H");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

/** Another device's move of F into `archive/` commits, is delivered to A, and A applies it. */
function pulledMove(w: World): void {
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
}

/** The server file is edited and then moved out of the folder; A writes nothing of either. */
function changedAndMovedElsewhere(w: World): void {
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C2, path: X });
  w.commit({ op: "OW", rev: "RW", kind: "move", hash: C2, path: Y });
}

/** The device fetches the server file by its ID and writes it where the server now has it. */
function fetchedElsewhere(w: World): void {
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RW"), path: Y });
  w.ledger.recordLocalWrite({ device: A, path: Y, contentHash: C2 });
}

/** The device reads the local file at X and durably queues it as a create there. */
function queueCreate(w: World, hash: ContentHash, id: string): void {
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: { path: X },
  });
}

/** The device sends the queued create, and the server commits it as a new file at X. */
function sendCreate(w: World, hash: ContentHash, id: string, made: FileId, revision: string): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "create",
    file: null,
    path: X,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: id, rev: revision, kind: "create", hash, file: made, path: X });
}

function createOfLocalFile(w: World, hash: ContentHash): void {
  queueCreate(w, hash, "OC");
  sendCreate(w, hash, "OC", G, "RG");
  w.decide(A, "OC", "create", "committed", { file: G, path: X, hash, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "committed", rev("RG"), hash);
}

test("decision I (seed 738): the local copy a pulled move took into an excluded folder is sent as a create once the folder is included again", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  changedAndMovedElsewhere(w);
  w.ledger.endCause(rule);
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), []);
  const made = w.ledger.identity.linkOf(G);
  assert.ok(made !== null, "G is the local file's own server file");
  assert.notEqual(made, w.ledger.identity.linkOf(F));
  assert.equal(w.ledger.identity.occupant(A, X)?.logical, made);
});

test("decision I (seed 738): the user's next save of that local file is the new file's edit", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  changedAndMovedElsewhere(w);
  w.ledger.endCause(rule);
  createOfLocalFile(w, C1);
  w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C3,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OS"),
    kind: "edit",
    file: G,
    path: X,
    base: rev("RG"),
    contentHash: C3,
  });
  assert.deepEqual(clauses(w), []);
});

test("decision I (seed 68): a file the user moved onto a path under the rule is sent as a create once the folder is included again", () => {
  const w = new World();
  // Server file H lies at X, and A holds it there.
  w.commit({ op: "OH", rev: "RH", kind: "create", hash: C2, file: H, path: X });
  w.ledger.recordDelivery({ device: A, file: H, revision: rev("RH"), path: X });
  w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C2 });
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: true });
  w.ledger.endCause(rule);
  w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C3,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  // The server file is moved elsewhere before the create commits.
  w.commit({ op: "OW", rev: "RW", kind: "move", hash: C2, file: H, path: Y });
  w.commit({ op: "OV", rev: "RV", kind: "move", hash: C1, path: path("notes/c.md") });
  createOfLocalFile(w, C3);
  assert.deepEqual(clauses(w), []);
  assert.ok(w.ledger.identity.linkOf(G) !== null, "G is the local file's own server file");
});

test("decision I (seeds 906, 786): the same create after the device fetched the server file where it now is", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  changedAndMovedElsewhere(w);
  w.ledger.endCause(rule);
  fetchedElsewhere(w);
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), []);
  assert.ok(w.ledger.identity.linkOf(G) !== null, "G is the local file's own server file");
});

test("still reported: the same create after the fetch when no rule ever covered the path", () => {
  const w = new World();
  pulledMove(w);
  changedAndMovedElsewhere(w);
  fetchedElsewhere(w);
  queueCreate(w, C1, "OC");
  sendCreate(w, C1, "OC", G, "RG");
  assert.deepEqual(clauses(w).slice(0, 1), ["G4:no-provenance"]);
});

test("still reported: the same create when no rule ever covered the path", () => {
  const w = new World();
  pulledMove(w);
  changedAndMovedElsewhere(w);
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: a create at a path a rule of the device still covers", () => {
  const w = new World();
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  changedAndMovedElsewhere(w);
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: the rule ended, and another rule covering the path began before the create", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  changedAndMovedElsewhere(w);
  w.ledger.endCause(rule);
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: the rule that ended was another device's", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: B, pathRule: "archive/" });
  pulledMove(w);
  changedAndMovedElsewhere(w);
  w.ledger.endCause(rule);
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: the rule that ended covered another folder", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "daily/" });
  pulledMove(w);
  changedAndMovedElsewhere(w);
  w.ledger.endCause(rule);
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: the file came to the path after the rule ended", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.ledger.endCause(rule);
  pulledMove(w);
  changedAndMovedElsewhere(w);
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: the device queued the create before the rule ended", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  changedAndMovedElsewhere(w);
  queueCreate(w, C1, "OC");
  w.ledger.endCause(rule);
  sendCreate(w, C1, "OC", G, "RG");
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: the device moved the file there with no pulled move behind it", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
  w.commit({ op: "OW", rev: "RW", kind: "move", hash: C1, path: Y });
  w.ledger.endCause(rule);
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), ["G4:no-provenance", "G5:unexplained-revision"]);
});

test("still reported: the file's server file is still live at that very path", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C2, path: X });
  w.ledger.endCause(rule);
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: a second create for the same file after one release", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  changedAndMovedElsewhere(w);
  w.ledger.endCause(rule);
  // The second create is queued with the version the first carries, before the first commits.
  queueCreate(w, C1, "OD");
  createOfLocalFile(w, C1);
  assert.deepEqual(clauses(w), []);
  w.commit({ op: "OG", rev: "RX", kind: "move", hash: C1, file: G, path: path("notes/g.md") });
  sendCreate(w, C1, "OD", G2, "RG2");
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

/**
 * Seed 2592 at 229 actions, device A: the device wrote F's delivered content at X itself, the user
 * saved over it, and the folder was excluded and included again while the server moved F away.
 */
function writtenThenSaved(options: {
  readonly save?: "before the rule ended" | "after" | "after, in the reconcile" | "none";
  /** When a reconcile that began after the write was open. */
  readonly reconcile?: "under the rule" | "before it began" | "after it ended" | "none";
}): World {
  const { save = "before the rule ended", reconcile = "none" } = options;
  const w = new World();
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C1 });
  const reconciled = () => {
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
  };
  if (reconcile === "before it began") reconciled();
  if (reconcile === "under the rule") w.ledger.recordReconcileStarted(A);
  const saved = () =>
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C3,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  if (save === "before the rule ended") saved();
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C2, path: X });
  w.commit({ op: "OW", rev: "RW", kind: "move", hash: C2, path: Y });
  w.ledger.endCause(rule);
  if (save === "after" || save === "after, in the reconcile") {
    if (save === "after" && reconcile === "under the rule") w.ledger.recordReconcileFinished(A);
    saved();
  }
  if (reconcile === "under the rule") w.ledger.recordReconcileFinished(A);
  if (reconcile === "after it ended") reconciled();
  fetchedElsewhere(w);
  createOfLocalFile(w, save === "none" ? C1 : C3);
  return w;
}

test("decision I (seed 2592): the user's save over the file's own delivered content, made before the rule ended", () => {
  const w = writtenThenSaved({});
  assert.deepEqual(clauses(w), []);
  assert.ok(w.ledger.identity.linkOf(G) !== null, "G is the local file's own server file");
});

test("still reported (seed 2592): saved over only after the rule ended, and not saved over at all", () => {
  assert.notDeepEqual(clauses(writtenThenSaved({ save: "after" })), []);
  assert.notDeepEqual(clauses(writtenThenSaved({ save: "none" })), []);
});

test("decision I (seed 1150): untouched, when a reconcile dropped its binding while the rule covered the path", () => {
  const w = writtenThenSaved({ save: "none", reconcile: "under the rule" });
  assert.deepEqual(clauses(w), []);
  assert.ok(w.ledger.identity.linkOf(G) !== null, "G is the local file's own server file");
});

test("decision I (user-choices seed 8): saved over after the rule ended, in the reconcile that ran under it", () => {
  const save = "after, in the reconcile";
  const w = writtenThenSaved({ save, reconcile: "under the rule" });
  assert.deepEqual(clauses(w), []);
  assert.ok(w.ledger.identity.linkOf(G) !== null, "G is the local file's own server file");
});

test("still reported (user-choices seed 8): saved once that reconcile had finished, or with none or an earlier one", () => {
  for (const reconcile of [
    "under the rule",
    "none",
    "before it began",
    "after it ended",
  ] as const) {
    assert.notDeepEqual(clauses(writtenThenSaved({ save: "after", reconcile })), [], reconcile);
  }
});

test("still reported (seed 1150): the reconcile ran before the rule began, or after it ended", () => {
  for (const reconcile of ["before it began", "after it ended"] as const) {
    assert.notDeepEqual(clauses(writtenThenSaved({ save: "none", reconcile })), [], reconcile);
  }
});

/**
 * Owner ruling of 2026-12-01 (user-choices seed 1102): the user saved F at X under the rule, another device moved F
 * out of the folder and deleted it there. A left the user's work at X and sends it once the rule ended.
 */
function leftBehind(options: {
  readonly saved?: "under the rule" | "before it";
  readonly told?: "under the rule" | "never" | "after it was taken up";
  readonly deleted?: boolean;
}): string[] {
  const { saved = "under the rule", told = "under the rule", deleted = true } = options;
  const w = new World();
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
  const save = () =>
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C3,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
  if (saved === "before it") save();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  if (saved === "under the rule") save();
  w.commit({ op: "OW", rev: "RW", kind: "move", hash: C1, path: Y });
  const tell = () => {
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("RW"), path: Y });
    w.ledger.recordLocalWrite({ device: A, path: Y, contentHash: C1 });
  };
  if (told === "under the rule") tell();
  w.commit({ op: "OD", rev: "RD", kind: "delete", hash: C1, path: Y, state: "deleted" });
  if (!deleted) {
    w.commit({ op: "OV", rev: "RV", kind: "revival", hash: C1, path: X });
  }
  w.ledger.endCause(rule);
  queueCreate(w, C3, "OC");
  if (told === "after it was taken up") tell();
  sendCreate(w, C3, "OC", G, "RG");
  return clauses(w);
}

test("owner ruling (user-choices seed 1102): the work a pulled move left behind is sent as a new file's, also once the file was deleted", () => {
  assert.deepEqual(leftBehind({}), []);
});

test("still reported: saved before the rule, never told of the move in time, or the file back at the path", () => {
  for (const options of [
    { saved: "before it" },
    { told: "after it was taken up" },
    { deleted: false },
  ] as const) {
    assert.notDeepEqual(leftBehind(options), [], JSON.stringify(options));
  }
});

interface GoneOn {
  /** The save the offer carried: the user's over the delivered content, or none. */
  readonly saved?: boolean;
  readonly rule?: boolean;
  readonly ended?: boolean;
  readonly movedOn?: boolean;
  readonly twice?: boolean;
}

/**
 * User-choices seed 766, device A: F's delivered content at X is the user's C2 by now, F is deleted on the
 * server, and a reconcile's offer of C2 is committed as G there. A rule began in that reconcile. The server
 * moves G to Y, the rule ends and A sends the local file at X as a create.
 */
function goneOnAsNewFile(shape: GoneOn = {}): string[] {
  const { saved = true, rule = true, ended = true, movedOn = true } = shape;
  const w = new World();
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X, origin: "web" });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
  w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C1 });
  w.commit({ op: "OD", rev: "RD", kind: "delete", hash: C1, path: X, state: "deleted" });
  const sent = saved ? C2 : C1;
  if (saved) {
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
  }
  w.ledger.recordReconcileStarted(A);
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: sent });
  const cause = rule ? w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" }) : null;
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OO"),
    kind: "reconcile-offer",
    file: null,
    path: X,
    base: null,
    contentHash: sent,
    fromQueuedOperation: true,
  });
  w.commit({ op: "OO", rev: "RG", kind: "create", hash: sent, file: G, path: X });
  w.acknowledge(A, "OO", "committed", rev("RG"), sent);
  w.ledger.recordReconcileFinished(A);
  if (movedOn) w.commit({ op: "OW", rev: "RW", kind: "move", hash: sent, file: G, path: Y });
  if (ended && cause !== null) w.ledger.endCause(cause);
  w.ledger.stamp();
  queueCreate(w, sent, "OC");
  sendCreate(w, sent, "OC", H, "RH");
  if (shape.twice === true) {
    queueCreate(w, sent, "OC2");
    sendCreate(w, sent, "OC2", G2, "RH2");
  }
  return clauses(w);
}

test("decision I (user-choices seed 766): so is the user's save that went on as the new file an offer made of it", () => {
  assert.deepEqual(goneOnAsNewFile(), []);
});

for (const [name, shape] of [
  ["no rule covered the path", { rule: false }],
  ["the rule still covers it", { ended: false }],
  ["the new file is still at that path", { movedOn: false }],
  ["a second create", { twice: true }],
] as [string, GoneOn][]) {
  test(`still reported: ${name} (seed 766)`, () => {
    assert.ok(goneOnAsNewFile(shape).length > 0);
  });
}

/**
 * Seed 2662 (FR-030, FR-050 rule 3): under the rule the device moved the user's own local file onto the
 * path (in the seed, to the path of the conflict copy its save had become), the user saved over it there,
 * and a pulled move took the server file out of the folder: the user's work stays where it lies. Once
 * the rule ends it is a new file's.
 */
function movedThenSaved(save: "under the rule" | "after it ended" | "none"): string[] {
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C2 });
  const saved = () =>
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
  if (save === "under the rule") saved();
  w.commit({ op: "OW", rev: "RW", kind: "move", hash: C1, path: Y });
  w.ledger.endCause(rule);
  if (save === "after it ended") saved();
  createOfLocalFile(w, save === "none" ? C2 : C3);
  return clauses(w);
}

test("decision I (seed 2662): the user's save over their own file the device had moved there under the rule", () => {
  assert.deepEqual(movedThenSaved("under the rule"), []);
});

test("still reported (seed 2662): saved over only after the rule ended, and not saved over at all", () => {
  assert.notDeepEqual(movedThenSaved("after it ended"), []);
  assert.notDeepEqual(movedThenSaved("none"), []);
});

/**
 * Seed 2662 at full length (decision AL): the same, and the device has written the server file where
 * the server now has it, so the logical file stands at two paths on the device. After the device queued
 * the create the user moves the local file on, and the device queues that move against the create. The
 * new server file is the moved local file's, and the move is sent as the new file's.
 */
function movedOnBehindCreate(shape: { moved?: false; writtenAgain?: false } = {}): World {
  const Z = path("archive/z.md");
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C2 });
  w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C3,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  w.commit({ op: "OW", rev: "RW", kind: "move", hash: C1, path: Y });
  w.ledger.endCause(rule);
  const written = () => {
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("RW"), path: Y });
    w.ledger.recordLocalWrite({ device: A, path: Y, contentHash: C1 });
  };
  written();
  queueCreate(w, C3, "OC");
  if (shape.moved !== false) {
    w.ledger.recordUserMove({ device: A, fromPath: X, toPath: Z, leavesSyncedSet: false });
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "move",
    });
  }
  if (shape.writtenAgain !== false) written();
  sendCreate(w, C3, "OC", G, "RG");
  w.decide(A, "OC", "create", "committed", { file: G, path: X, hash: C3, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "committed", rev("RG"), C3);
  return w;
}

function moveOfG(w: World, to: string): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OV"),
    kind: "move",
    file: G,
    path: path(to),
    base: rev("RG"),
    contentHash: null,
  });
}

test("decision AL (seed 2662): the move the user made behind the queued create is the new file's, though the device wrote the old server file elsewhere", () => {
  for (const shape of [{}, { writtenAgain: false }] as const) {
    const w = movedOnBehindCreate(shape);
    assert.deepEqual(clauses(w), [], "the create is explained");
    moveOfG(w, "archive/z.md");
    assert.deepEqual(clauses(w), [], JSON.stringify(shape));
    assert.equal(
      w.ledger.identity.occupant(A, path("archive/z.md"))?.logical,
      w.ledger.identity.linkOf(G),
      "the moved local file is the new file's",
    );
  }
});

test("still reported (seed 2662): a move of the new file where the user never moved the local file", () => {
  const moved = movedOnBehindCreate();
  moveOfG(moved, "archive/y.md");
  assert.deepEqual(clauses(moved), ["G4:no-provenance"]);
  const stayed = movedOnBehindCreate({ moved: false });
  moveOfG(stayed, "archive/z.md");
  assert.deepEqual(clauses(stayed), ["G4:no-provenance"]);
});
