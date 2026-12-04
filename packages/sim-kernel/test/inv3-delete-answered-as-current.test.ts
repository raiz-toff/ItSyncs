/**
 * INV-3 (seed 3520, device B; seed 5398, device A): a device fetches a file's current content and the
 * answer names the file's committed delete, before the page that holds the delete's entry reached the
 * device. The wire contract answers such a download with the deleted revision, and the device applies
 * the journaled delete to its unchanged local file. That answer explains the removal.
 *
 * Still reported: no such answer; one after the removal; one for another file; one that names a live
 * revision; a download of bytes that only happen to be those of the deleted revision; content that is
 * no revision of the file; and a removal once a later entry of the file reached the device.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, FileId, RevisionId, Seq } from "@obsidockd/protocol";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, C1, C4, F, file, P, path, R1, rev, World } from "./invariant-fixtures.js";

const FB = file("FB");
const Q = path("notes/b.md");

interface Shape {
  readonly answer?: "current" | "bytes" | "none";
  readonly names?: RevisionId;
  readonly of?: FileId;
  readonly after?: boolean;
  readonly content?: ContentHash;
  /** The file's revival reached the device between the answer and the removal. */
  readonly revived?: boolean;
}

function world(shape: Shape = {}): World {
  const { answer = "current", names = rev("R2"), of = F, content = C1 } = shape;
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C1, file: FB, path: Q });
  w.commit({ op: "OX", rev: "RB2", kind: "delete", hash: C1, file: FB, path: Q, state: "deleted" });
  w.commit({ op: "OD", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
  const answered = (): void => {
    if (answer === "bytes")
      w.ledger.recordDownload({ device: A, revision: names, contentHash: C1 });
    if (answer !== "current") return;
    w.ledger.recordDelivery({ device: A, file: of, revision: names, path: P, current: true });
  };
  if (shape.after !== true) answered();
  if (shape.revived === true) {
    w.commit({ op: "OR", rev: "R3", kind: "revival", hash: C1 });
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: w.state.server.currentEpoch,
      seq: w.state.server.journal.at(-1)?.seq as Seq,
      kind: "revival",
      file: F,
      revision: rev("R3"),
      path: P,
    });
  }
  w.removal(A, P, content);
  if (shape.after === true) answered();
  return w;
}

const found = (w: World): string[] =>
  checkInv3(w.state, w.ledger)
    .map((finding) => finding.clause)
    .filter((clause) => clause === "local-removal");

describe("INV-3: a committed delete named by a download answer as the file's current revision", () => {
  test("it explains the removal of the unchanged local file", () => {
    assert.deepEqual(found(world()), []);
  });

  for (const [name, shape] of [
    ["no answer named it", { answer: "none" }],
    ["the answer came after the removal", { after: true }],
    ["the answer named another file's delete", { of: FB, names: rev("RB2") }],
    ["the answer named this file with another file's delete", { names: rev("RB2") }],
    ["the answer named a live revision", { names: R1 }],
    ["the device only downloaded bytes of the deleted revision", { answer: "bytes" }],
    ["the removed content is no revision of the file", { content: C4 }],
    ["the file's revival reached the device before the removal", { revived: true }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(found(world(shape)), ["local-removal"]);
    });
  }
});
