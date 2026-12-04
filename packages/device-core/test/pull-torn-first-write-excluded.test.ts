/**
 * FR-125 (user-choices seed 369, device B): a first write of a file the device never held found the
 * user's own file at its path after a restart and waits for that content's conflict copy. The rules then
 * came to exclude the path, and another entry of the file arrived. Its binding gave way to an exclusion,
 * so the copy's acknowledgement found no write to end: the intent stood for ever, the device reported
 * *syncing* for good and recorded nothing at the path. The entry waits behind the write instead.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, PresentedEntry } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import {
  B_MD,
  C2,
  C3,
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
  seq,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const G1 = fileId("G1");
const COPY = path("notes/b (conflict).md");

/** F2's first write at notes/b.md was cut by a crash; the user's C9 was there at the restart. */
function waits(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]), {
    revision: rev("R102"),
    path: B_MD,
    content: C3,
  });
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
  rig.vault.userSave(B_MD, text(C9));
  rig.vault.takeEvents();
  rig.boot();
  rig.deliverEvents();
  return rig;
}

function exclude(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
}

const FOLDER_MOVE: PresentedEntry = {
  kind: "folder-move",
  seq: seq(102),
  file: null,
  revisions: [
    {
      file: F2,
      revision: rev("R102"),
      hash: hashOf(C3),
      size: text(C3).length,
      path: B_MD,
      state: "live",
      changes: ["path"],
      role: "current",
    },
  ],
  members: [{ file: F2, revision: rev("R102"), fromPath: path("old/b.md"), toPath: B_MD }],
  holdId: null,
  autoMerged: false,
  envelope: null,
};

/** Delivers F2's entry at 101 again and the one at 102, then answers the conflict copy. */
function finished(rig: Rig, later: PresentedEntry): Rig {
  rig.input({ kind: "connection-lost" });
  rig.input({ kind: "app-state", state: "network-regained" });
  for (let guard = 0; guard < 20 && rig.state.awaiting !== null; guard++) {
    if (rig.state.awaiting.kind === "pull") {
      const cursor = rig.snapshot().state.cursor ?? pos(100);
      const entries =
        cursor.seq < 102n
          ? [entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 }), later]
          : [];
      const end = pos(102);
      const response = page(rig.counter(), entries, { start: cursor, end, head: pos(103) });
      rig.input({ kind: "response", response });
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
  return rig;
}

const EDIT = entry({ seq: 102, file: F2, path: B_MD, content: C3 });

for (const [name, later] of [
  ["an edit", EDIT],
  ["a folder move", FOLDER_MOVE],
] as const) {
  test(`the write ends when its copy is acknowledged under the rules, after ${name} of the file`, () => {
    const rig = waits();
    exclude(rig, ["notes"]);
    finished(rig, later);
    assert.deepEqual(rig.snapshot().intents, [], "no write waits for ever");
    assert.equal(rig.read(B_MD), C9, "the user's file is left as it is");
    const f2 = rig.bindingOf(F2);
    assert.ok(f2 !== undefined && neverHeld(f2), "the server's file waits as one never held");
    assert.equal(f2.pending, null);
  });
}

test("near miss: with the path included the write is finished once the copy is acknowledged", () => {
  const rig = finished(waits(), EDIT);
  assert.deepEqual(rig.snapshot().intents, []);
  assert.equal(rig.read(B_MD), C3);
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("seed 4881: an entry that moves the file into an excluded folder leaves no write waiting for ever", () => {
  const rig = waits();
  exclude(rig, ["archive"]);
  const IN = path("archive/b.md");
  rig.respondTransfer = serveContents(new Map([["R101", C2]]), {
    revision: rev("R102"),
    path: IN,
    content: C3,
  });
  finished(rig, entry({ seq: 102, kind: "move", file: F2, path: IN, content: C3 }));
  assert.deepEqual(rig.snapshot().intents, []);
  assert.deepEqual(
    rig.snapshot().exclusions.map((e) => [e.fileId, e.path]),
    [[F2, IN]],
  );
  // What the user saves at the old path is recorded again.
  rig.vault.userSave(B_MD, text("a new file"));
  rig.deliverEvents();
  assert.ok(rig.queue().some((q) => q.contentHash === hashOf("a new file")));
});
