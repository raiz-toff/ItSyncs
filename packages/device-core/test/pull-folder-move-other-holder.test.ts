/**
 * A folder-move member whose binding names a path another file's bytes hold (FR-050 rule 2,
 * FR-119; seed 877 at 224 actions, `no-quiescence`).
 *
 * The user creates a file and deletes it before its create is sent. A pull binds another device's
 * file at the same path and writes it there, and then the create is acknowledged, so the deleted
 * file's binding names the path too while its delete is still queued. The local bytes there are the
 * other file's. Before the fix, a folder-move entry for the deleted file read those bytes as its own
 * differing content and sent the path back for recording, the recording found the other file
 * unchanged, and the entry ran again: the device read and hashed the path for ever.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry, SequencedRequest } from "@obsidockd/protocol";
import {
  C1,
  C2,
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

type Op = Extract<SequencedRequest, { kind: "push" }>["operations"][number];

const FO = fileId("FO");
const FX = fileId("FX");
const X_MD = path("notes/x.md");
const X_NEW = path("archive/x.md");

function folderEntry(at: number): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(at),
    file: null,
    revisions: [
      {
        file: FX,
        revision: rev("MX"),
        hash: hashOf(C2),
        size: text(C2).length,
        path: X_NEW,
        state: "live",
        changes: ["path"],
        role: "current",
      },
    ],
    members: [{ file: FX, revision: rev("MX"), fromPath: X_MD, toPath: X_NEW }],
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

test("FR-050, FR-119: a folder-move member whose path holds another file's bytes is not recorded again and again", () => {
  const rig = Rig.synced();
  rig.boot(); // the start pull is outstanding
  rig.vault.userSave(X_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(X_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "delete"],
  );
  // Another device's file FO arrives at the path the user emptied.
  rig.respondTransfer = serveContents(new Map([["RO", C1]]));
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, kind: "create", file: FO, revision: "RO", path: X_MD, content: C1 }),
    ]),
  });
  assert.equal(rig.read(X_MD), C1);
  const create = rig.lastOps().find((o) => o.kind === "create") as Op;
  assert.ok(create !== undefined, "the create is sent");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: create.operationId,
          outcome: "committed",
          revision: rev("RX"),
          contentHash: hashOf(C2),
          position: pos(102),
          file: FX,
          currentPath: X_MD,
        },
      ],
      pos(102),
    ),
  });
  assert.equal(rig.lastSent().kind, "pull");
  // Another device moved FX's folder before the delete reached the server.
  rig.input({
    kind: "response",
    response: page(rig.counter(), [folderEntry(103)], {
      start: rig.snapshot().state.cursor ?? pos(101),
    }),
  });
  assert.equal(rig.read(X_MD), C1, "FO's bytes stay where they are");
  assert.equal(rig.read(X_NEW), null, "FO's bytes are not moved as FX's");
  assert.equal(rig.bindingOf(FO)?.path, X_MD);
  assert.ok(
    rig.queue().some((q) => q.kind === "delete"),
    "the user's delete of FX is still queued",
  );
  assert.ok(
    !rig.queue().some((q) => q.kind === "edit"),
    "FO's unchanged bytes are never recorded as an edit",
  );
});
