/**
 * INV-3 (seed 5672, device A; seed 5338, device C): the user renames an adopted conflict copy, and
 * before the device sends that move another device deletes the copy's file. The journaled delete
 * names the path the server knew; the device applies it to its unchanged local file, where the user's
 * rename put it (rule 6a). The delete of the copy explains that removal.
 *
 * Still reported: no delete of the copy delivered first; a removal where the user's renames did not
 * take the copy, such as the original's own path or a path of another of its renames; a rename that
 * did not start at a path of the copy's; content that is no revision of the copy; and a rename the
 * device never took in.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, Seq, VaultPath } from "@obsidockd/protocol";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, C1, C2, C3, C4, F, file, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const TO = path("notes/c.md");
const ON = path("daily/c.md");
const RG1 = rev("RG1");
const RG2 = rev("RG2");

interface Shape {
  readonly delivered?: boolean;
  /** Each rename of the user's, in order. */
  readonly renames?: readonly (readonly [VaultPath, VaultPath])[];
  readonly removed?: VaultPath;
  readonly content?: ContentHash;
  /** The device crashed before it queued the rename. */
  readonly unseen?: boolean;
}

function world(shape: Shape = {}): World {
  const { delivered = true, renames = [[Q, TO]], removed = TO, content = C2 } = shape;
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.sendConflictCopy(A, "O3", C2, R1);
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  for (const [fromPath, toPath] of renames) {
    w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
  }
  if (shape.unseen === true) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  w.commit({
    op: "OD",
    rev: "RG2",
    kind: "delete",
    hash: C2,
    file: G,
    path: Q,
    state: "deleted",
  });
  if (delivered) {
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: w.state.server.currentEpoch,
      seq: w.state.server.journal.at(-1)?.seq as Seq,
      kind: "delete",
      file: G,
      revision: RG2,
      path: Q,
    });
  }
  w.removal(A, removed, content, { logical: w.ledger.identity.linkOf(F) });
  return w;
}

const found = (w: World): string[] =>
  checkInv3(w.state, w.ledger)
    .map((finding) => finding.clause)
    .filter((clause) => clause === "local-removal");

describe("INV-3: the removal of an adopted copy the user had renamed", () => {
  test("a journaled delete of the copy explains it at the path the user renamed it to", () => {
    assert.deepEqual(found(world()), []);
  });

  test("also after a second rename", () => {
    assert.deepEqual(
      found(
        world({
          renames: [
            [Q, TO],
            [TO, ON],
          ],
          removed: ON,
        }),
      ),
      [],
    );
  });

  for (const [name, shape] of [
    ["no delete of the copy reached the device first", { delivered: false }],
    ["the removal emptied the original's path", { removed: P }],
    ["the removal emptied a path no rename of the user's led to", { removed: ON }],
    ["the rename was of the original's local file", { renames: [[P, TO]] }],
    ["the removed content is no revision of the copy", { content: C3 }],
    [
      "the copy was renamed on and the removal emptied the path between",
      {
        renames: [
          [Q, TO],
          [TO, ON],
        ],
      },
    ],
    ["the device never took the rename in", { unseen: true }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(found(world(shape)), ["local-removal"]);
    });
  }

  test("still reported: other content the user saved over the renamed copy", () => {
    assert.deepEqual(found(world({ content: C4 })), ["local-removal"]);
  });
});
