/**
 * Decision F (seed 3300, device A): the user moves a synced file to the very path a pulled move takes
 * it to. The device finds its own move already made, binds the file there and queues no move. It then
 * sends the user's save there as an edit of that file. The move was taken in, so at the next crash the
 * file does not become a new logical file, and the later edits and the delete are that file's.
 *
 * Still judged never taken in: a move with no such edit sent; one whose save was made before the move
 * or at another path; one when the last entry delivered names another path; an edit of another server
 * file, or one sent after the user moved the file on; and the file sent as a create.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FileId, Seq, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const FB = file("FB");
const TO = path("notes/b.md");
const ELSE = path("daily/c.md");
const ON = path("archive/d.md");
const R2 = rev("R2");

interface Shape {
  /** Where the pulled move has the file. */
  readonly server?: VaultPath;
  readonly delivered?: boolean;
  readonly saved?: "after" | "before" | "none";
  readonly sent?: FileId | "create";
  /** The user moved the file on before the edit was sent. */
  readonly movedOn?: boolean;
}

function world(shape: Shape = {}): World {
  const { server = TO, delivered = true, saved = "after", sent = F, movedOn = false } = shape;
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: ELSE });
  w.commit({ op: "OM", rev: "R2", kind: "move", hash: C1, path: server, origin: "api" });
  if (delivered) {
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: w.state.server.currentEpoch,
      seq: w.state.server.journal.at(-1)?.seq as Seq,
      kind: "move",
      file: F,
      revision: R2,
      path: server,
    });
  }
  const save = (at: VaultPath): void => {
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: at, contentHash: C2 });
  };
  if (saved === "before") save(P);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: TO, leavesSyncedSet: false });
  if (saved === "after") save(TO);
  if (movedOn) {
    w.ledger.recordUserMove({ device: A, fromPath: TO, toPath: ON, leavesSyncedSet: false });
  }
  if (saved !== "none") {
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C2,
      target: sent === "create" ? { path: TO } : { file: sent },
    });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: sent === "create" ? "create" : "edit",
      file: sent === "create" ? null : sent,
      path: sent === "create" ? TO : null,
      base: sent === "create" ? null : sent === F ? R1 : rev("RB"),
      contentHash: C2,
    });
  }
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  return w;
}

const unseen = (w: World): boolean =>
  w.ledger.log.moves.filter((m) => m.device === A && w.ledger.isUnobserved(m)).length > 0;

describe("decision F: a user's move that met the pulled move of the same file", () => {
  test("the device sent the save made there as that file's edit: the move was taken in", () => {
    const w = world();
    assert.equal(unseen(w), false);
    const there = w.ledger.identity.occupant(A, TO);
    assert.equal(there?.logical, w.ledger.identity.linkOf(F), "the file stays the file it was");
  });

  for (const [name, shape] of [
    ["the device sent nothing of it", { saved: "none" }],
    ["the save was made before the move", { saved: "before" }],
    ["the server has the file elsewhere", { server: ON }],
    ["no entry named the path to the device", { delivered: false }],
    ["the edit is of another server file", { sent: FB }],
    ["the device sent it as a create", { sent: "create" }],
  ] as [string, Shape][]) {
    test(`still judged never taken in: ${name}`, () => {
      assert.equal(unseen(world(shape)), true);
    });
  }

  test("still judged never taken in: the user moved the file on before the edit was sent", () => {
    const w = world({ movedOn: true });
    const first = w.ledger.log.moves.find((m) => m.device === A && m.toPath === TO);
    assert.ok(first !== undefined && w.ledger.isUnobserved(first));
  });
});
