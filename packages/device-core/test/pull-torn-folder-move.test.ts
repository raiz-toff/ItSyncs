/**
 * FR-125, FR-054 (seed 3832, device B): the first write of a file the device never held waits for the
 * conflict copy of the content found at its path, and the server moves the file meanwhile with its
 * folder. The entry waits behind the write, as a single file's entry does: the write finishes when
 * the copy is answered, and that content is not sent again as a new file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import {
  B_MD,
  C2,
  C9,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const G1 = fileId("G1");
const TO = path("old/b.md");
const COPY = path("notes/b (conflict).md");

/** F2's first write at notes/b.md was cut by a crash; `there` is at the path at the restart. */
function restarted(there: string): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(
    new Map([
      ["R101", C2],
      ["R102", C2],
      ["RC", C9],
    ]),
    { revision: rev("R102"), path: TO, content: C2 },
  );
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [
          entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 }),
        ]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  rig.vault.userSave(B_MD, text(there));
  rig.vault.takeEvents();
  rig.boot();
  rig.deliverEvents();
  return rig;
}

/** The pull that brings the move, then the copy's answer, then pulls until the device is quiet. */
function movedThenCopied(rig: Rig, kind: "folder-move" | "move"): void {
  const one = entry({
    seq: 102,
    kind,
    file: F2,
    revision: "R102",
    path: TO,
    content: C2,
    changes: ["path"],
  });
  const members = [{ file: F2, revision: rev("R102"), fromPath: B_MD, toPath: TO }];
  const moved = kind === "move" ? one : { ...one, members };
  const entries = [entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 }), moved];
  let cursor = rig.snapshot().state.cursor ?? pos(100);
  rig.input({
    kind: "response",
    response: page(rig.counter(), entries, { start: cursor, end: pos(102) }),
  });
  for (let guard = 0; guard < 12 && rig.state.awaiting !== null; guard++) {
    if (rig.state.awaiting.kind === "pull") {
      rig.answerPulls(pos(103));
      continue;
    }
    const answers: OperationResult[] = rig.lastOps().map((op) =>
      op.kind === "conflict-copy"
        ? {
            operationId: op.operationId,
            outcome: "conflict-copy",
            copy: { file: G1, path: COPY, revision: rev("RC") },
            contentHash: hashOf(C9),
            position: pos(103),
            file: F2,
          }
        : { operationId: op.operationId, outcome: "retry-later" },
    );
    rig.input({ kind: "response", response: pushResult(rig.counter(), answers, pos(103)) });
  }
  cursor = rig.snapshot().state.cursor ?? pos(100);
  rig.deliverEvents();
}

const creates = (rig: Rig): unknown[] =>
  rig.queue().flatMap((q) => (q.kind === "create" ? [q.target] : []));

for (const kind of ["folder-move", "move"] as const) {
  const what = kind === "move" ? "near miss: a single file's move" : "seed 3832: a folder move";
  test(`FR-125 (${what}) pulled while the first write waits for its copy waits behind it`, () => {
    const rig = restarted(C9);
    assert.equal(rig.snapshot().intents.filter((i) => i.awaitingCopy).length, 1);
    movedThenCopied(rig, kind);
    assert.deepEqual(creates(rig), [], "the copied content is not sent again");
    assert.equal(rig.read(B_MD), null, "nothing stays at the old path");
    assert.equal(rig.read(TO), C2, "the file is where the server moved it");
    assert.deepEqual(rig.snapshot().intents, []);
  });
}
