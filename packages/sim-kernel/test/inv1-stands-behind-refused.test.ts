/**
 * INV-1, FR-044 and FR-049 (seed 5279, device A). F is a copy the device wrote at P, where the server
 * held it. The device's own move of F to Q, recorded before it held F, is committed, and its next move of
 * F to Z is refused. F stands at P, where neither the user nor the server has it now, with its blocked
 * item. At Q stands G, whose own move there the server refused, so the device cannot place F there. That
 * explains F's path difference.
 *
 * Still reported: any part of that missing.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/c.md");
const Z = path("daily/c.md");
const W = path("archive/g.md");
const ELSEWHERE = path("daily/b.md");

interface Shape {
  /** Who moved F to Q. */
  readonly mover?: DeviceId | "web";
  /** Where G's refused move was to, where A binds it, and whether its item is reported there. */
  readonly refusedAt?: VaultPath | null;
  readonly boundAt?: VaultPath;
  readonly item?: boolean;
  /** Where F stands on A, and its bytes. */
  readonly standsAt?: VaultPath;
  readonly local?: typeof C1;
  /** A file stands at Q on A. */
  readonly atQ?: boolean;
  readonly fBlocked?: boolean;
}

function sentMove(w: World, device: DeviceId, id: string, of: typeof F, to: VaultPath): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "move",
    file: of,
    path: to,
    base: rev("R1"),
    contentHash: null,
  });
}

function behind(shape: Shape = {}): World {
  const {
    mover = A,
    refusedAt = Q,
    boundAt = Q,
    item = true,
    standsAt = P,
    local = C1,
    atQ = true,
    fBlocked = true,
  } = shape;
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: W });
  if (mover === "web") {
    w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  } else {
    w.ledger.recordUserMove({ device: mover, fromPath: P, toPath: Q, leavesSyncedSet: false });
    sentMove(w, mover, "OM", F, Q);
    w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: Q });
  }
  sentMove(w, A, "OZ", F, Z);
  w.decide(A, "OZ", "move", "path-collision", { file: null, path: null });
  if (refusedAt !== null) {
    sentMove(w, A, "OQ", G, refusedAt);
    w.decide(A, "OQ", "move", "path-collision", { file: null, path: null });
  }
  for (const device of [B]) {
    const b = w.dev(device);
    b.files = [
      { path: Q, contentHash: C1 },
      { path: W, contentHash: C2 },
    ];
    b.bindings = [
      { file: F, path: Q, baseHash: C1 },
      { file: G, path: W, baseHash: C2 },
    ];
  }
  const a = w.dev(A);
  a.files = [{ path: standsAt, contentHash: local }];
  if (atQ) a.files.push({ path: Q, contentHash: C2 });
  a.bindings = [
    { file: F, path: standsAt, baseHash: C1 },
    { file: G, path: boundAt, baseHash: C2 },
  ];
  if (fBlocked) {
    a.items.push({
      kind: "blocked",
      path: standsAt,
      file: F,
      contentHash: null,
      targetPath: null,
    });
  }
  if (item) {
    a.items.push({ kind: "blocked", path: boundAt, file: G, contentHash: null, targetPath: null });
  }
  return w;
}

function pathOfF(w: World): number {
  return checkInv1(w.state, w.ledger).filter(
    (f) =>
      f.clause === "device:path" &&
      f.message.startsWith("device A") &&
      f.message.includes(`file ${F} `),
  ).length;
}

describe("INV-1: a refused file that waits behind another refused file (seed 5279)", () => {
  test("accepted", () => {
    assert.equal(pathOfF(behind()), 0);
  });
});

describe("INV-1: a refused file behind another, still reported", () => {
  const cases: readonly [string, Shape][] = [
    ["the server's path was another device's move", { mover: B }],
    ["the server's path was a web move", { mover: "web" }],
    ["no refusal of the other file", { refusedAt: null }],
    ["a refusal of the other file at another path", { refusedAt: ELSEWHERE }],
    ["the other file is bound elsewhere", { boundAt: ELSEWHERE }],
    ["no blocked item for the other file", { item: false }],
    ["no file at the server's path", { atQ: false }],
    ["bytes that are none of the file's revisions", { local: C3 }],
    ["a place the server never held the file at", { standsAt: ELSEWHERE }],
    ["no blocked item for the file", { fBlocked: false }],
  ];
  for (const [name, shape] of cases) {
    test(name, () => {
      assert.equal(pathOfF(behind(shape)), 1);
    });
  }

  test("the other file's refusal has ended", () => {
    const w = behind();
    sentMove(w, A, "OQ2", G, ELSEWHERE);
    w.decide(A, "OQ2", "move", "committed", { file: G, path: ELSEWHERE });
    assert.equal(pathOfF(w), 1);
  });
});
