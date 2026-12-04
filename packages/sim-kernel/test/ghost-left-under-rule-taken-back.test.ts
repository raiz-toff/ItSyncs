/**
 * Decision H in the ledger (user-choices seeds 498 and 821). A pulled move took F into a folder device A
 * excludes, and an entry A then durably took in has F outside it again. A has bound its own copy again,
 * to move it there, and reports it while another file keeps the path (rule 2a): what the user saves in it
 * meanwhile is F's, no file of its own.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { clauses, queue, read, save, sendCreate, sendEdit } from "./history-kit.js";
import { A, C1, C2, E1, F, P, path, rev, World } from "./invariant-fixtures.js";

const X = path("archive/a.md");
const OUT = path("inbox.md");
const IN = path("archive/b.md");

interface Shape {
  readonly back?: VaultPath | null;
  readonly takenIn?: boolean;
  readonly after?: boolean;
  readonly deleted?: boolean;
  readonly create?: boolean;
}

function world(shape: Shape = {}): string[] {
  const { back = OUT, takenIn = true, after = false, deleted = false, create = false } = shape;
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  const applied = () => {
    const entry = w.state.server.journal.at(-1);
    assert.ok(entry !== undefined);
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: entry.seq });
  };
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
  applied();
  const takenBack = () => {
    if (back === null) return;
    const gone = deleted ? { kind: "delete", state: "deleted" } : { kind: "move", state: "live" };
    w.commit({ op: "OB", rev: "RB", hash: C1, path: back, ...gone } as never);
    if (takenIn) applied();
  };
  if (!after) takenBack();
  save(w, X, C2, C1);
  if (after) takenBack();
  w.ledger.endCause(rule);
  read(w, X, C2);
  if (create) {
    queue(w, "OC", { path: X }, C2);
    sendCreate(w, "OC", X, C2);
  } else {
    queue(w, "OE", { file: F }, C2);
    sendEdit(w, "OE", F, C2);
  }
  return clauses(w);
}

describe("a save in a copy the device has taken back out of the excluded folder", () => {
  test("is sent as the file's edit", () => {
    assert.deepEqual(world(), []);
  });

  for (const [name, shape] of [
    ["no entry took it back", { back: null }],
    ["the device never took that entry in", { takenIn: false }],
    ["it took it in after the save", { after: true }],
    ["the entry keeps it where the rule excludes", { back: IN }],
    ["the entry is a delete", { deleted: true }],
  ] as [string, Shape][]) {
    test(`still reported as an edit: ${name}`, () => {
      assert.deepEqual(world(shape), ["G3:conflicting-link"]);
    });
    test(`a create is the file's own: ${name}`, () => {
      assert.deepEqual(world({ ...shape, create: true }), []);
    });
  }
});
