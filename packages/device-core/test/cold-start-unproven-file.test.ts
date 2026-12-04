/**
 * FR-071, FR-073 (seeds 2991 and 4032): one reconcile offers the local file at a path and the server
 * commits it as file L. The server then moves L on (a web move), another file takes the path, and the
 * same pass offers a queued create's frozen content there: the answer is a conflict copy naming that
 * other file. It shows that L is not at the path, not that L is gone (seed 347, a rollback). The local
 * file is not sent again before the first pull says which: when the pull names L, the local file is L
 * again and follows its move; when it passes without L, the file is sent as a new one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, OperationResult, PresentedEntry } from "@obsidockd/protocol";
import { isLive } from "../src/core.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  B_MD,
  C1,
  C2,
  C3,
  C9,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  Rig,
  rejection,
  rev,
  serveContents,
  text,
} from "./harness.js";

const FX = fileId("FX");
const MOVED = path("notes/moved.md");

interface Run {
  readonly rig: Rig;
  readonly first: FileId;
}

/** The reconcile has finished, its scan has run, and the first pull is outstanding. */
function finished(between: (rig: Rig) => void = () => undefined): Run {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  server.held.set(hashOf(C2), C2);
  server.held.set(hashOf(C3), C3);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C3));
  let first: FileId | null = null;
  server.decide = (offer): OperationResult => {
    if (first === null) {
      const committed = server.commit(offer);
      first = committed.file ?? null;
      return committed;
    }
    return server.conflictCopy(offer, FX);
  };
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.ok(first !== null, "the local file was committed");
  rig.deliverEvents();
  between(rig);
  rig.deliverEvents();
  rig.respondTransfer = serveContents(
    new Map([
      ["NR121", C3],
      ["RM", C3],
      ["RX", C9],
      ["CR122", C2],
    ]),
    { revision: rev("RM"), path: MOVED, content: C3 },
  );
  return { rig, first };
}

const created = (file: FileId): PresentedEntry =>
  entry({ seq: 121, kind: "create", file, revision: "NR121", path: B_MD, content: C3 });
const moved = (file: FileId): PresentedEntry =>
  entry({
    seq: 123,
    kind: "move",
    file,
    revision: "RM",
    path: MOVED,
    content: C3,
    changes: ["path"],
  });

function pulled(rig: Rig, entries: readonly PresentedEntry[], end = 124): void {
  assert.equal(rig.state.awaiting?.kind, "pull");
  rig.input({
    kind: "response",
    response: page(rig.counter(), [...entries], { start: pos(120), end: pos(end) }),
  });
  rig.deliverEvents();
}

const creates = (rig: Rig): (readonly [unknown, unknown])[] =>
  rig
    .queue()
    .filter((q) => q.kind === "create")
    .map((q) => [q.target, q.contentHash] as const);

test("seeds 2991, 4032: a file the server moved on during the reconcile is not sent again, and follows its move", () => {
  const { rig, first } = finished();
  assert.deepEqual(creates(rig), [], "nothing is recorded before the pull");
  pulled(rig, [created(first), moved(first)]);
  assert.deepEqual(creates(rig), []);
  const bound = rig.bindingOf(first);
  assert.ok(bound !== undefined && isLive(bound));
  assert.equal(bound.path, MOVED);
  assert.equal(bound.unproven, undefined);
  assert.equal(rig.read(MOVED), C3, "the local file followed");
  assert.equal(rig.read(B_MD), null);
});

test("seed 347: a file the pull does not name was rolled back, and its content is sent as a new file", () => {
  const { rig, first } = finished();
  assert.deepEqual(creates(rig), []);
  pulled(rig, []);
  assert.deepEqual(creates(rig), [[{ kind: "path", path: B_MD }, hashOf(C3)]]);
  assert.equal(rig.bindingOf(first), undefined);
  assert.equal(rig.read(B_MD), C3);
});

test("a crash before the pull changes nothing", () => {
  const { rig, first } = finished((r) => {
    r.crash();
    r.boot();
  });
  assert.deepEqual(creates(rig), []);
  pulled(rig, [created(first), moved(first)]);
  assert.deepEqual(creates(rig), []);
  assert.equal(rig.read(MOVED), C3);
});

test("other content the user saved there meanwhile is a new file", () => {
  const { rig, first } = finished((r) => {
    r.vault.userSave(B_MD, text("newer"));
  });
  assert.deepEqual(creates(rig), [[{ kind: "path", path: B_MD }, hashOf("newer")]]);
  pulled(rig, [created(first), moved(first)]);
  assert.equal(rig.read(B_MD), "newer", "the user's file stays");
  assert.deepEqual(creates(rig), [[{ kind: "path", path: B_MD }, hashOf("newer")]]);
});

test("a file the user deleted meanwhile is not bound again as held there, nor reported missing", () => {
  const { rig, first } = finished((r) => {
    r.vault.userDelete(B_MD);
  });
  pulled(rig, [created(first), moved(first)]);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(creates(rig), []);
  assert.equal(rig.read(B_MD), null);
});
