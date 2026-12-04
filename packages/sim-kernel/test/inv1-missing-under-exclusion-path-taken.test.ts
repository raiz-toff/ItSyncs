/**
 * INV-1, FR-119 with decision H (seed 9, device B): F is missing on device A at P, and the server moved
 * F into a folder A excludes, so A keeps F's binding and missing item at P and records the exclusion at
 * Q. Then the server's file G came to P and A wrote it there. The local file at P is G's, so it is no
 * local copy of F left behind. So is a file G the server has elsewhere because it refused A's own move
 * of G to exactly P, and that outcome stands (seed 819, device A). Still reported: any other local file at P.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const G = file("G");

interface Shape {
  readonly local?: typeof C1 | null;
  readonly bound?: boolean;
  readonly serverG?: VaultPath | null;
  readonly missing?: boolean;
  readonly rule?: boolean;
  /** The server has a newer revision of F since, in the excluded folder. */
  readonly newer?: boolean;
  /** The server refused a device's move of G to a path (seed 819). */
  readonly refused?: { readonly at?: VaultPath; readonly by?: typeof A };
}

function problems(shape: Shape = {}): string[] {
  const { local = C2, bound = true, serverG = P, missing = true, rule = true } = shape;
  const w = new World();
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  if (rule) w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.ledger.recordUserMove({ device: B, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: Q });
  if (shape.newer) {
    w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C3, path: Q, origin: "web" });
  }
  const b = w.dev(B);
  b.files = [{ path: Q, contentHash: C1 }];
  b.bindings = [{ file: F, path: Q, baseHash: C1 }];
  const a = w.dev(A);
  a.files = local === null ? [] : [{ path: P, contentHash: local }];
  a.bindings = [{ file: F, path: P, baseHash: C1 }];
  if (serverG !== null) {
    w.commit({
      op: "OG",
      rev: "RG",
      kind: "create",
      hash: C2,
      file: G,
      path: serverG,
      origin: "web",
    });
    b.files.push({ path: serverG, contentHash: C2 });
    b.bindings.push({ file: G, path: serverG, baseHash: C2 });
  }
  if (shape.refused !== undefined) {
    const to = shape.refused.at ?? P;
    const by = shape.refused.by ?? A;
    w.ledger.recordUserMove({
      device: by,
      fromPath: path("todo.md"),
      toPath: to,
      leavesSyncedSet: false,
    });
    w.ledger.recordPathOperationQueued({ device: by, files: [G], queued: [], kind: "move" });
    w.ledger.recordOperationSent({
      device: by,
      operationId: op("OR"),
      kind: "move",
      file: G,
      path: to,
      base: rev("RG"),
      contentHash: null,
    });
    w.decide(by, "OR", "move", "path-collision", { file: null, path: null });
  }
  if (bound) a.bindings.push({ file: G, path: P, baseHash: C2 });
  a.items.push({ kind: "excluded", path: Q, file: F, contentHash: null });
  if (missing) a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
  return checkInv1(w.state, w.ledger)
    .filter((f) => /^device:(path|content)$/.test(f.clause))
    .filter((f) => f.message.startsWith("device A: file F "))
    .map((f) => f.message);
}

test("seed 9: the file now at the missing file's path is another server file's", () => {
  assert.deepEqual(problems(), []);
});

test("seed 819: the file there is one whose move there the server refused", () => {
  assert.deepEqual(problems({ serverG: path("todo.md"), refused: {} }), []);
});

test("user-choices seed 800: so are its bytes, when the server changed the missing file since", () => {
  assert.deepEqual(problems({ newer: true }), []);
});

test("near miss: with nothing at the path it is explained as before", () => {
  assert.deepEqual(problems({ local: null, bound: false, serverG: null }), []);
});

for (const [name, shape] of [
  ["the missing file's own bytes are there", { local: C1 }],
  ["bytes no server file has there", { local: C3 }],
  ["the device does not bind the other file there", { bound: false }],
  ["the server has the other file elsewhere", { serverG: path("todo.md") }],
  ["the server has no other file", { serverG: null }],
  [
    "the server refused it at another path",
    { serverG: path("todo.md"), refused: { at: path("daily/z.md") } },
  ],
  [
    "the server refused another device's move of it there",
    { serverG: path("todo.md"), refused: { by: B } },
  ],
  ["other bytes than the refused file has", { serverG: path("todo.md"), refused: {}, local: C3 }],
  ["the refused file is not bound there", { serverG: path("todo.md"), refused: {}, bound: false }],
  ["no missing item", { missing: false }],
  ["no rule", { rule: false }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    assert.ok(problems(shape).length > 0);
    assert.ok(problems({ ...shape, newer: true }).length > 0);
  });
}
