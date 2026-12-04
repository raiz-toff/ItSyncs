/**
 * INV-1, decision M (seeds 522, 776, 781): the server holds file F at another path of a folder device A
 * excludes, and A keeps F bound where the user's own work under the rule stands: it moves nothing there.
 * Under a rule the path difference is explained; with a blocked item naming that path, another file
 * that waits for it is explained too (seed 781). Still reported: any part of that missing.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, F, file, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const COPY = path("archive/a-copy.md");
const OUT = path("inbox.md");
const T = path("todo.md");
const G = file("G");

interface Shape {
  readonly rule?: "archive/" | "archive/a.md" | null;
  readonly ended?: boolean;
  readonly save?: "under" | "before-recorded" | "before-unrecorded" | "elsewhere" | null;
  readonly movedBefore?: "this file" | "another";
  readonly bytes?: typeof C2;
  readonly server?: VaultPath;
  /** G is live on the server at `Q` and waits on A at `T`, with an item naming `Q`. */
  readonly waiting?: boolean;
}

function kept(shape: Shape = {}): string[] {
  const { rule = "archive/", ended = false, save = "under", movedBefore } = shape;
  const { bytes = C2, server = COPY, waiting = false } = shape;
  const w = new World();
  w.commit({ op: "OF", rev: "RF", kind: "edit", hash: C1, path: server, origin: "web" });
  if (movedBefore !== "this file") {
    w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C1 });
  }
  const put = (at: VaultPath) =>
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  if (movedBefore === "this file") {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  }
  if (movedBefore === "another") {
    put(T);
    w.ledger.recordUserMove({ device: A, fromPath: T, toPath: Q, leavesSyncedSet: false });
  }
  if (save === "before-recorded" || save === "before-unrecorded") put(Q);
  if (save === "before-recorded") {
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: "OQ" as never,
      contentHash: C2,
      target: { path: Q },
    });
  }
  const cause =
    rule === null ? null : w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  if (save === "under") put(Q);
  if (save === "elsewhere") put(path("archive/other.md"));
  if (ended && cause !== null) w.ledger.endCause(cause);
  const b = w.dev(B);
  b.files = [{ path: server, contentHash: C1 }];
  b.bindings = [{ file: F, path: server, baseHash: C1 }];
  const a = w.dev(A);
  a.files = [{ path: Q, contentHash: bytes }];
  a.bindings = [{ file: F, path: Q, baseHash: C1 }];
  if (waiting) {
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: Q, origin: "web" });
    b.files.push({ path: Q, contentHash: C3 });
    b.bindings.push({ file: G, path: Q, baseHash: C3 });
    a.files.push({ path: T, contentHash: C3 });
    a.bindings.push({ file: G, path: T, baseHash: C3 });
    a.items.push({ kind: "blocked", path: T, file: G, contentHash: null, targetPath: Q });
  }
  return checkInv1(w.state, w.ledger)
    .filter((f) => f.clause === "device:path" && f.message.startsWith("device A"))
    .map((f) => (f.message.includes("file G ") ? "G" : "F"));
}

describe("decision M: the user's work under the rule keeps the file where it stands", () => {
  test("a save made there under the rule, or first seen under it", () => {
    assert.deepEqual(kept(), []);
    assert.deepEqual(kept({ save: "before-unrecorded" }), []);
  });

  test("user-choices seed 89: another file the user moved there before owes the server nothing", () => {
    assert.deepEqual(kept({ movedBefore: "another" }), []);
  });

  test("seed 781: a file that waits for that path is explained too", () => {
    assert.deepEqual(kept({ waiting: true }), []);
  });

  for (const [name, shape] of [
    ["no rule", { rule: null }],
    ["the rule has ended", { ended: true }],
    ["the rule does not cover where the server has the file", { rule: "archive/a.md" }],
    ["the server has the file in a synced folder", { server: OUT }],
    ["no save there", { save: null }],
    ["the save was recorded before the rule", { save: "before-recorded" }],
    ["the save is at another path", { save: "elsewhere" }],
    ["other bytes there", { bytes: C3 }],
    ["the user moved the file there before the rule", { movedBefore: "this file" }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.ok(kept(shape).includes("F"), "the file itself");
      assert.ok(kept({ ...shape, waiting: true }).includes("G"), "and the one that waits");
    });
  }
});
