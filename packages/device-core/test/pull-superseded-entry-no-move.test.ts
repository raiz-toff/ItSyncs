/**
 * An entry the device's own later acknowledged move has superseded moves no local file (FR-052,
 * FR-045, machine-interface 5.5 rule 4, owner decisions H and AC).
 *
 * The device excludes `notes/`. Its file F1 lives at archive/a.md. The device's own edit of F1 was
 * acknowledged as entry 101 (path notes/a.md, so under the exclusion), and its own move of F1 to
 * archive/a.md as entry 102, which became `lastAck` and left the edit's revision unrecognised by
 * rule 1. The next page carries both entries. Entry 101 holds exactly the content the device
 * holds (`heldContentSeq` is 101), so it is not older by content; the later acknowledgement
 * places the file, so it is older by path. It must not move the file into the excluded folder,
 * which would end the file's syncing (decision H), or anywhere else.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry } from "@obsidockd/protocol";
import {
  A_MD,
  binding,
  C1,
  entry,
  F1,
  page,
  path,
  Rig,
  type RigOptions,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const ARCHIVE_A = path("archive/a.md");
const ARCHIVE_B = path("archive/b.md");
const EXCLUDES_NOTES: RigOptions = {
  capabilities: { rules: { excludedFolders: [path("notes")] } },
};

/** F1 bound at archive/a.md: own edit acknowledged at 101, own move acknowledged at 102. */
function held(): Rig {
  const rig = new Rig(EXCLUDES_NOTES);
  rig.seed([
    binding({
      fileId: F1,
      path: ARCHIVE_A,
      base: rev("R101"),
      heldContentSeq: seq(101),
      appliedSeq: seq(100),
      lastAck: { revisionId: "R102" as never, seq: seq(102) },
    }),
  ]);
  rig.vault.seedFile(ARCHIVE_A, text(C1));
  rig.respondTransfer = serveContents(new Map());
  rig.boot();
  return rig;
}

const ownEdit = (): PresentedEntry =>
  entry({ seq: 101, file: F1, path: A_MD, content: C1, revision: "R101" });
const ownMove = (): PresentedEntry =>
  entry({
    seq: 102,
    file: F1,
    path: ARCHIVE_A,
    content: C1,
    revision: "R102",
    kind: "move",
    changes: ["path"],
  });

function deliver(rig: Rig, entries: PresentedEntry[]): void {
  rig.input({ kind: "response", response: page(rig.counter(), entries) });
}

const vaultMoves = (rig: Rig) =>
  rig.emitted.filter((e) => e.kind === "vault-apply" && e.intent.action === "move");

test("FR-052, decision H: an entry the device's own later acknowledged move superseded does not move the file into an excluded folder", () => {
  const rig = held();
  deliver(rig, [ownEdit(), ownMove()]);
  assert.equal(rig.read(ARCHIVE_A), C1, "the local file stays where the user put it");
  assert.equal(rig.read(A_MD), null, "nothing is moved under the excluded folder");
  assert.deepEqual(vaultMoves(rig), [], "no move of the local file happens, to any path");
  const bound = rig.bindingOf(F1);
  assert.ok(bound !== undefined && bound.tombstone !== true, "the file is still bound");
  assert.equal(bound?.path, ARCHIVE_A);
  assert.deepEqual(
    rig.snapshot().exclusions.filter((e) => e.fileId === F1),
    [],
    "no exclusion is recorded for the file",
  );
  assert.equal(rig.snapshot().state.cursor?.seq, 102n, "the page is applied through the move");
});

test("decision H proper: another device's move into the excluded folder still takes the file out of the synced set", () => {
  const rig = new Rig(EXCLUDES_NOTES);
  rig.seed([binding({ fileId: F1, path: ARCHIVE_A })]);
  rig.vault.seedFile(ARCHIVE_A, text(C1));
  rig.respondTransfer = serveContents(new Map());
  rig.boot();
  deliver(rig, [
    entry({ seq: 101, file: F1, path: A_MD, content: C1, kind: "move", changes: ["path"] }),
  ]);
  assert.equal(rig.read(A_MD), C1, "the local file moved into the excluded folder");
  assert.equal(rig.read(ARCHIVE_A), null);
  assert.equal(rig.bindingOf(F1), undefined, "and left the synced set");
  assert.deepEqual(
    rig
      .snapshot()
      .exclusions.filter((e) => e.fileId === F1)
      .map((e) => e.kind),
    ["excluded"],
  );
});

test("FR-052: a pulled move newer than everything the device acknowledged still moves the file", () => {
  const rig = held();
  deliver(rig, [
    entry({
      seq: 103,
      file: F1,
      path: ARCHIVE_B,
      content: C1,
      revision: "R103",
      kind: "move",
      changes: ["path"],
    }),
  ]);
  assert.equal(rig.read(ARCHIVE_B), C1, "entry 103 moved the file");
  assert.equal(rig.read(ARCHIVE_A), null);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, ARCHIVE_B);
});

test("rule 1: the device's own entry, recognised by lastAck, is still skipped", () => {
  const rig = held();
  deliver(rig, [ownMove()]);
  assert.deepEqual(vaultMoves(rig), []);
  assert.equal(rig.read(ARCHIVE_A), C1);
  assert.equal(rig.bindingOf(F1)?.path, ARCHIVE_A);
  assert.equal(rig.snapshot().state.cursor?.seq, 102n);
});
