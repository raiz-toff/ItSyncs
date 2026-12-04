/**
 * INV-1, FR-049 rule 5 with FR-044 (user-choices seed 82, device A). The server has F in a folder A
 * excludes. A's user had moved F out of it to Q before the rule began, and the server refused A's move
 * there. Edits of F that reach A after that are under the excluded path, so A takes none in: F's content
 * at Q may be the older revision A holds, while the rule and the refusal stand.
 *
 * Still reported: no rule, one that ended, one over another folder; no refusal; content that is no revision
 * of F; a later revision that reached A before the rule; no excluded item at the server's path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Seq } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, C1, C3, C4, F, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("daily/c.md");

interface Shape {
  readonly rule?: "notes/" | "archive/" | null;
  readonly ended?: boolean;
  readonly refused?: boolean;
  readonly local?: typeof C1;
  readonly early?: boolean;
  readonly item?: boolean;
}

function content(shape: Shape = {}): number {
  const { rule = "notes/", ended = false, refused = true, local = C1, early = false } = shape;
  const w = new World();
  w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C3, path: P, origin: "web" });
  const deliver = () =>
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: w.state.server.currentEpoch,
      seq: w.state.server.journal.at(-1)?.seq as Seq,
      kind: "edit",
      file: F,
      revision: rev("R2"),
      path: P,
    });
  if (early) deliver();
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({
    device: A,
    files: [F],
    queued: [],
    kind: "move",
    toPaths: [Q],
  });
  const cause =
    rule === null ? null : w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  if (!early) deliver();
  if (refused) {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM"),
      kind: "move",
      file: F,
      path: Q,
      base: R1,
      contentHash: null,
    });
    w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  }
  if (ended && cause !== null) w.ledger.endCause(cause);
  const a = w.dev(A);
  a.files = [{ path: Q, contentHash: local }];
  a.bindings = [{ file: F, path: Q, baseHash: local }];
  if (shape.item !== false) a.items.push({ kind: "excluded", path: P, file: F, contentHash: null });
  a.items.push({ kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null });
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.clause === "device:content" && f.message.startsWith("device A: file F "),
  ).length;
}

test("user-choices seed 82: the older revision it holds, at the refused path, while the rule stands", () => {
  assert.equal(content(), 0);
});

for (const [name, shape] of [
  ["no rule", { rule: null }],
  ["a rule over another folder", { rule: "archive/" }],
  ["the rule has ended", { ended: true }],
  ["no refusal", { refused: false }],
  ["content that is no revision of the file", { local: C4 }],
  ["the later revision reached the device before the rule", { early: true }],
  ["no excluded item", { item: false }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    assert.equal(content(shape), 1);
  });
}
