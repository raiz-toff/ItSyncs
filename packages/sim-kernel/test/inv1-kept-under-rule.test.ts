/**
 * INV-1, FR-049 rule 2a with decision H (seed 4896, device C). Device A excludes archive/, and the user
 * puts a file of their own at Q in it, which A never records. Then B's move takes F to Q on the server:
 * A cannot place F there, keeps it at P and reports it with a blocked item naming Q. That explains F's
 * path difference. Still reported: any part of that missing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, C4, F, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const OTHER = path("archive/other.md");

interface Shape {
  readonly rule?: "archive/" | "daily/" | null;
  readonly ended?: boolean;
  readonly put?:
    | "save"
    | "move"
    | "before"
    | "device"
    | "own copy"
    | "own copy of an excluded file"
    | "in reconcile"
    | "before reconcile"
    | "in finished reconcile"
    | "between rules"
    | "between rules, read"
    | "between rules, read before"
    | null;
  readonly standing?: boolean;
  readonly bound?: boolean;
  readonly item?: VaultPath | null;
  /** The bytes of F on A, and whether the server has a newer revision of F. */
  readonly local?: typeof C1;
  readonly newer?: boolean;
}

function kept(shape: Shape = {}): number {
  const { rule = "archive/", ended = false, put = "save", standing = true } = shape;
  const { bound = false, item = Q, local = C1, newer = false } = shape;
  const server = newer ? C3 : C1;
  const w = new World();
  const save = (at: VaultPath) =>
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  if (put === "before" || put === "before reconcile") save(Q);
  if (put === "in reconcile" || put === "before reconcile") w.ledger.recordReconcileStarted(A);
  if (put === "in finished reconcile") w.ledger.recordReconcileStarted(A);
  if (put === "in reconcile" || put === "in finished reconcile") save(Q);
  if (put === "in finished reconcile") w.ledger.recordReconcileFinished(A);
  if (put?.startsWith("between rules")) {
    const earlier = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    w.ledger.endCause(earlier);
    const read = () => w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    if (put === "between rules, read before") {
      save(Q);
      read();
    }
    save(Q);
    if (put === "between rules, read") read();
  }
  const cause =
    rule === null ? null : w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  if (put === "save") save(Q);
  if (put === "move") {
    save(OTHER);
    w.ledger.recordUserMove({ device: A, fromPath: OTHER, toPath: Q, leavesSyncedSet: true });
  }
  if (put === "own copy" || put === "own copy of an excluded file") {
    const from = put === "own copy" ? path("todo.md") : OTHER;
    w.ledger.recordLocalWrite({ device: A, path: from, contentHash: C2 });
    w.ledger.recordLocalMove({ device: A, fromPath: from, toPath: Q, contentHash: C2 });
  }
  if (put === "device") w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C2 });
  if (ended && cause !== null) w.ledger.endCause(cause);
  w.ledger.recordUserMove({ device: B, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: Q });
  if (newer) w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C3, path: Q, origin: "web" });
  const b = w.dev(B);
  b.files = [{ path: Q, contentHash: server }];
  b.bindings = [{ file: F, path: Q, baseHash: server }];
  const a = w.dev(A);
  a.files = [{ path: P, contentHash: local }];
  if (standing) a.files.push({ path: Q, contentHash: C2 });
  a.bindings = [{ file: F, path: P, baseHash: C1 }];
  if (bound) a.bindings.push({ file: "G" as typeof F, path: Q, baseHash: C2 });
  if (item !== null) {
    a.items.push({ kind: "blocked", path: P, file: F, contentHash: null, targetPath: item });
  }
  return checkInv1(w.state, w.ledger).filter(
    (f) => ["device:path", "device:content"].includes(f.clause) && f.message.startsWith("device A"),
  ).length;
}

test("seed 4896: the user's own file at the server's path under the rule explains the path", () => {
  assert.equal(kept(), 0);
  assert.equal(kept({ put: "move" }), 0);
});

test("user-choices seed 311: so does the device's own copy that a pulled move took there under the rule", () => {
  assert.equal(kept({ put: "own copy" }), 0);
  assert.equal(kept({ put: "own copy of an excluded file" }), 1);
  assert.equal(kept({ put: "own copy", rule: "daily/" }), 1);
  assert.equal(kept({ put: "own copy", ended: true }), 1);
  assert.equal(kept({ put: "own copy", standing: false }), 1);
});

test("seed 4742: so it explains an older revision of the file's own line there", () => {
  assert.equal(kept({ newer: true }), 0);
});

test("user-choices seeds 589 and 630: a save the same reconcile kept from the device until the rule", () => {
  assert.equal(kept({ put: "in reconcile" }), 0);
});

test("user-choices seed 1320: a save between two rules, which the device never read", () => {
  assert.equal(kept({ put: "between rules" }), 0);
});

for (const [name, shape] of [
  ["a save between two rules, which the device read", { put: "between rules, read" }],
  ["a save over one the device read between the rules", { put: "between rules, read before" }],
  ["a save before a reconcile in which the rule began", { put: "before reconcile" }],
  ["a save in a reconcile that finished before the rule", { put: "in finished reconcile" }],
  ["bytes that are none of the file's", { local: C4 }],
  ["bytes that are none of the file's, behind a newer revision", { local: C4, newer: true }],
  ["no rule", { rule: null }],
  ["a rule for another folder", { rule: "daily/" }],
  ["the rule has ended", { ended: true }],
  ["nothing the user put there", { put: null }],
  ["a file put there before the rule", { put: "before" }],
  ["the device's own write there", { put: "device" }],
  ["no file there on the device", { standing: false }],
  ["the device binds a file there", { bound: true }],
  ["no blocked item", { item: null }],
  ["an item naming another target", { item: OTHER }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    assert.ok(kept(shape) > 0);
  });
}

/** A also binds G at P, where the server has G, with `unheld` as given; F's bytes are there. */
function waitingBehind(shape: { readonly unheld?: boolean; readonly item?: boolean } = {}): number {
  const { unheld = true, item = true } = shape;
  const G = "G" as typeof F;
  const w = new World();
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordUserMove({ device: B, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: Q });
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: P, origin: "web" });
  const b = w.dev(B);
  b.files = [
    { path: Q, contentHash: C1 },
    { path: P, contentHash: C3 },
  ];
  b.bindings = [
    { file: F, path: Q, baseHash: C1 },
    { file: G, path: P, baseHash: C3 },
  ];
  const a = w.dev(A);
  a.files = [
    { path: P, contentHash: C1 },
    { path: Q, contentHash: C2 },
  ];
  a.bindings = [
    { file: F, path: P, baseHash: C1 },
    { file: G, path: P, baseHash: C3, ...(unheld ? { unheld: true as const } : {}) },
  ];
  if (item) {
    a.items.push({ kind: "blocked", path: P, file: F, contentHash: null, targetPath: Q });
  }
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.clause === "device:content" && f.message.includes("file G "),
  ).length;
}

test("seed 5009: a file never held that waits for the kept file's path is explained with it", () => {
  assert.equal(waitingBehind(), 0);
});

test("still reported: a held file there, and no item for the kept file", () => {
  assert.equal(waitingBehind({ unheld: false }), 1);
  assert.equal(waitingBehind({ item: false }), 1);
});
