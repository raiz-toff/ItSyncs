/**
 * INV-1, FR-049 rule 5 (user-choices seeds 213, 748 and 971): device A holds F at a path one of its rules
 * excludes, and the server moved it to a path another of them excludes. A moves nothing and records F as
 * excluded where the server has it. Each path must be covered by a rule that stands.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, F, path, World } from "./invariant-fixtures.js";

const AT = path("archive/a.md");
const SERVER = path("daily/a.md");

interface Shape {
  readonly rules?: readonly string[];
  readonly end?: string;
  readonly item?: typeof AT | null;
}

function reported(shape: Shape = {}): string[] {
  const { rules = ["archive/", "daily/"], end, item = SERVER } = shape;
  const w = new World();
  for (const pathRule of rules) {
    const cause = w.ledger.recordSelectiveSyncRule({ device: A, pathRule });
    if (pathRule === end) w.ledger.endCause(cause);
  }
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C2, path: SERVER, origin: "web" });
  const b = w.dev(B);
  b.files = [{ path: SERVER, contentHash: C2 }];
  b.bindings = [{ file: F, path: SERVER, baseHash: C2 }];
  const a = w.dev(A);
  a.files = [{ path: AT, contentHash: C1 }];
  a.bindings = [{ file: F, path: AT, baseHash: C1 }];
  if (item !== null) a.items.push({ kind: "excluded", path: item, file: F, contentHash: null });
  return checkInv1(w.state, w.ledger)
    .filter((f) => f.message.startsWith("device A"))
    .map((f) => f.clause);
}

describe("a held file between two paths the device's rules exclude", () => {
  test("its excluded item explains the path and the content", () => {
    assert.deepEqual(reported(), []);
    assert.deepEqual(reported({ item: AT }), []);
  });

  for (const [name, shape] of [
    ["only the server's path is covered", { rules: ["daily/"] }],
    ["only the local path is covered", { rules: ["archive/"] }],
    ["the rule of the server's path has ended", { end: "daily/" }],
    ["the rule of the local path has ended", { end: "archive/" }],
    ["no excluded item", { item: null }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(reported(shape), ["device:path", "device:content"]);
    });
  }
});
