/**
 * FR-044 with FR-050 rules 2 and 3 (seed 2603 at full length, device B): a pulled folder move names
 * a file whose own move the server refused, and whose local content the user saved at the refused
 * path. The refusal withholds that save, so asking for it to be recorded before the entry is decided
 * never ends. The content is kept as it is, as a single file's entry keeps it.
 *
 * Near miss: with no refusal, the save is recorded first and the entry is then decided.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry } from "@obsidockd/protocol";
import {
  A_MD,
  C1,
  C9,
  F1,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  text,
} from "./harness.js";

const P = path("notes/p.md");
const TO = path("archive/a.md");

function folderMove(): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(102),
    file: null,
    revisions: [
      {
        file: F1,
        revision: rev("R102"),
        hash: hashOf(C1),
        size: text(C1).length,
        path: TO,
        state: "live",
        changes: ["path"],
        role: "current",
      },
    ],
    members: [{ file: F1, revision: rev("R102"), fromPath: A_MD, toPath: TO }],
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

function pull(rig: Rig): void {
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  const { cursor } = rig.snapshot().state;
  assert.ok(cursor !== null);
  const response = page(rig.counter(), [folderMove()], { start: cursor, end: pos(102) });
  let steps = 0;
  rig.input({ kind: "response", response }, () => {
    steps += 1;
    assert.ok(steps < 500, "the device never finishes the entry");
    return false;
  });
}

test("seed 2603: a folder move naming a file whose refusal withholds its save is applied", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, P);
  rig.deliverEvents();
  const [move] = rig.queue();
  assert.ok(move?.kind === "move");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: move.operationId, outcome: "path-collision", collidingPaths: [P] },
    ]),
  });
  rig.answerPulls(pos(101));
  rig.vault.userSave(P, text(C9));
  rig.deliverEvents();
  pull(rig);
  assert.equal(rig.snapshot().state.cursor?.seq, seq(102), "the page is applied");
  assert.equal(rig.read(P), C9, "the user's content stays where it is");
  assert.equal(rig.snapshot().blocked.length, 1, "the refusal stands");
});

test("near miss: with no refusal the save is recorded first", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.seedFile(A_MD, text(C9));
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls(pos(101));
  pull(rig);
  assert.ok(
    rig.queue().some((q) => q.kind === "edit" && q.contentHash === hashOf(C9)),
    "the user's content is recorded",
  );
});
