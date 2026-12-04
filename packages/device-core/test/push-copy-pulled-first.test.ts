/**
 * A conflict copy the device pulled before its own copy's acknowledgement named it (FR-030, FR-052,
 * Table O, INV-3; decision C left open, settled 2026-11-22 as option A2). Another device's conflict
 * copy G of the same bytes reaches this device by a pull while its stale edit is being resolved, so
 * its own conflict copy comes back `already-present` naming G, with G already bound here at G's
 * path and written there.
 *
 * The end state equals the acknowledgement-first order: the user's bytes end at the user's chosen
 * path as the copy (or the copy is deleted everywhere), the original keeps the server's content at
 * its path, and no stray file is left. The file the pull wrote is recorded as a leftover and removed
 * only once the acknowledged delete or move of the copy backs the removal. A crash at each durable
 * step in between recovers to the same end state.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  Operation,
  OperationResult,
  PresentedEntry,
  SequencedRequest,
} from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  C1,
  C2,
  C3,
  C9,
  entry,
  F1,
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

const C5 = "content five";
const G1 = fileId("G1");
const COPY_MD = path("notes/a (conflict).md");
const ARCHIVE_MD = path("archive/a.md");
const CONTENTS = [C1, C2, C3, C5, C9];

type Push = Extract<SequencedRequest, { kind: "push" }>;

/**
 * The server, as far as these runs need it: G's journal from seq 101 on, F's current revision R3
 * holding C9 (served by download only), and the answer to each pushed operation on G.
 */
class Server {
  readonly entries: PresentedEntry[] = [
    entry({
      seq: 101,
      kind: "conflict-copy",
      file: G1,
      revision: "RC",
      content: C2,
      path: COPY_MD,
    }),
  ];
  readonly answered = new Map<string, OperationResult>();
  gPath = COPY_MD;
  gContent = C2;

  head(): number {
    return Number((this.entries[this.entries.length - 1] as PresentedEntry).seq);
  }

  serve(rig: Rig): void {
    rig.respondTransfer = serveContents(
      new Map([
        ["R1", C1],
        ["RC", C2],
      ]),
      { revision: rev("R3"), path: A_MD, content: C9 },
    );
  }

  /** The result for one operation, the same again for a retry (FR-043). */
  answer(op: Operation): OperationResult {
    const known = this.answered.get(op.operationId);
    if (known !== undefined) return known;
    const seq = this.head() + 1;
    const revision = `RG${seq}`;
    const committed = (fields: Partial<OperationResult>): OperationResult => ({
      operationId: op.operationId,
      outcome: "committed",
      revision: rev(revision),
      position: pos(seq),
      file: G1,
      currentPath: this.gPath,
      ...fields,
    });
    let result: OperationResult;
    if (op.kind === "conflict-copy") {
      result = {
        operationId: op.operationId,
        outcome: "already-present",
        copy: { file: G1, path: COPY_MD, revision: rev("RC") },
        contentHash: hashOf(C2),
        currentPath: COPY_MD,
      };
    } else if (op.kind === "edit" && op.file === G1) {
      this.gContent = CONTENTS.find((c) => hashOf(c) === op.content.hash) ?? C2;
      this.entries.push(
        entry({ seq, file: G1, revision, content: this.gContent, path: this.gPath }),
      );
      result = committed({ contentHash: op.content.hash });
    } else if (op.kind === "delete" && op.file === G1) {
      this.entries.push(
        entry({
          seq,
          file: G1,
          revision,
          content: this.gContent,
          path: this.gPath,
          state: "deleted",
        }),
      );
      result = committed({});
    } else if (op.kind === "move" && op.file === G1) {
      this.gPath = op.toPath;
      this.entries.push(
        entry({
          seq,
          kind: "move",
          file: G1,
          revision,
          content: this.gContent,
          path: this.gPath,
          changes: ["path"],
        }),
      );
      result = committed({ currentPath: this.gPath });
    } else {
      throw new Error(`unexpected ${op.kind} in this run`);
    }
    this.answered.set(op.operationId, result);
    return result;
  }

  /** Answers the outstanding request. Returns false when nothing is outstanding. */
  respond(rig: Rig, stopBefore?: (effect: DeviceEffect) => boolean): boolean {
    if (rig.state.awaiting === null) return false;
    const request = rig.lastSent();
    if (request.kind === "push") {
      const results = (request as Push).operations.map((op) => this.answer(op));
      rig.input(
        { kind: "response", response: pushResult(rig.counter(), results, pos(this.head())) },
        stopBefore,
      );
      return true;
    }
    if (request.kind !== "pull") throw new Error(`unexpected ${request.kind}`);
    const cursor = rig.snapshot().state.cursor ?? pos(100);
    const entries = this.entries.filter((e) => e.seq > cursor.seq);
    rig.input(
      {
        kind: "response",
        response: page(rig.counter(), entries, { start: cursor, end: pos(this.head()) }),
      },
      stopBefore,
    );
    return true;
  }

  /** Answers every request until the device is quiet. */
  drive(rig: Rig): void {
    for (let guard = 0; guard < 50; guard++) if (!this.respond(rig)) return;
    throw new Error("the device never became quiet");
  }
}

/** Restarts the device from its store, as after a crash, and answers it until it is quiet. */
function crashAndRecover(rig: Rig, server: Server): void {
  rig.crash();
  server.serve(rig);
  rig.boot();
  server.drive(rig);
}

/**
 * The device's edit of F (C1 to C2) came back stale; the pull that follows brings G; the device's
 * own conflict copy of C2 is then outstanding.
 */
function copyOutstandingAfterPull(): { rig: Rig; server: Server } {
  const server = new Server();
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit !== undefined);
  rig.respondTransfer = serveContents(
    new Map([
      ["R1", C1],
      ["RC", C2],
    ]),
    { revision: rev("R3"), path: A_MD, content: C3 },
  );
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: edit.operationId, outcome: "stale", revision: rev("R3"), file: F1 },
    ]),
  });
  server.respond(rig);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(COPY_MD), C2, "the pull wrote G at its own path");
  assert.equal(rig.bindingOf(G1)?.path, COPY_MD);
  const ops = rig.lastOps();
  assert.equal(ops.length, 1);
  assert.equal(ops[0]?.kind, "conflict-copy");
  server.serve(rig);
  return { rig, server };
}

/** Then the user saves C5 and deletes the file, both recorded behind the copy. */
function deleteQueued(): { rig: Rig; server: Server } {
  const { rig, server } = copyOutstandingAfterPull();
  rig.vault.userSave(A_MD, text(C5));
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  return { rig, server };
}

/** Then the user moves the file to archive/a.md, recorded behind the copy. */
function moveQueued(): { rig: Rig; server: Server } {
  const { rig, server } = copyOutstandingAfterPull();
  rig.vault.userRename(A_MD, ARCHIVE_MD);
  rig.deliverEvents();
  return { rig, server };
}

function localPaths(rig: Rig): string[] {
  return rig.vault
    .list()
    .map((f) => f.path as string)
    .sort();
}

function assertDeletedEverywhere(rig: Rig, server: Server): void {
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.queue, []);
  assert.deepEqual(snapshot.intents, []);
  assert.equal(server.entries[server.entries.length - 1]?.revisions[0]?.state, "deleted");
  assert.equal(rig.read(COPY_MD), null, "no stray local file of the copy");
  assert.equal(rig.read(A_MD), C9, "the original keeps the server's content at its path");
  assert.deepEqual(localPaths(rig), [A_MD]);
  assert.deepEqual(snapshot.missing, []);
  assert.ok(snapshot.bindings.every((b) => b.leftover === undefined));
  const g = rig.bindingOf(G1);
  assert.ok(g === undefined || g.tombstone === true, "the copy's binding has ended");
}

function assertMovedCopy(rig: Rig, server: Server): void {
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.queue, []);
  assert.deepEqual(snapshot.intents, []);
  assert.equal(server.gPath, ARCHIVE_MD, "the move moved the copy on the server");
  assert.equal(rig.read(ARCHIVE_MD), C2, "the user's bytes are at the user's path as the copy");
  assert.equal(rig.bindingOf(G1)?.path, ARCHIVE_MD);
  assert.equal(rig.read(COPY_MD), null, "no stray local file of the copy");
  assert.equal(rig.read(A_MD), C9, "the original keeps the server's content at its path");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.deepEqual(localPaths(rig), [ARCHIVE_MD, A_MD].sort());
  assert.deepEqual(snapshot.missing, []);
  assert.ok(snapshot.bindings.every((b) => b.leftover === undefined));
}

const isApplyAt = (at: string) => (effect: DeviceEffect) =>
  effect.kind === "vault-apply" && effect.intent.path === at && effect.intent.action !== "write";

/** Answers requests until a push carrying an operation of `kind` is outstanding, left open. */
function untilPushOf(rig: Rig, server: Server, kind: Operation["kind"]): void {
  for (let guard = 0; guard < 50; guard++) {
    const request = rig.lastSent();
    if (
      rig.state.awaiting !== null &&
      request.kind === "push" &&
      (request as Push).operations.some((op) => op.kind === kind)
    ) {
      return;
    }
    if (!server.respond(rig)) break;
  }
  throw new Error(`no ${kind} was sent`);
}

test("FR-030, FR-143, INV-3: a copy pulled first, then named by the device's copy whose delete is queued, leaves no stray file", () => {
  const { rig, server } = deleteQueued();
  untilPushOf(rig, server, "delete");
  assert.equal(rig.read(COPY_MD), C2, "nothing is removed before the delete commits");
  const delOp = (rig.lastSent() as Push).operations[0];
  assert.ok(delOp?.kind === "delete" && delOp.file === G1, "the delete goes to the copy");
  server.drive(rig);
  assertDeletedEverywhere(rig, server);
});

test("FR-030, FR-026, INV-3: a copy pulled first, then named by the device's copy whose move is queued, moves the copy, not the original", () => {
  const { rig, server } = moveQueued();
  untilPushOf(rig, server, "move");
  const move = (rig.lastSent() as Push).operations[0];
  assert.ok(move?.kind === "move");
  assert.equal(move.file, G1, "the move follows the copy, as in the acknowledgement-first order");
  assert.equal(move.toPath, ARCHIVE_MD);
  assert.equal(rig.read(COPY_MD), C2, "nothing is removed before the move commits");
  server.drive(rig);
  assertMovedCopy(rig, server);
});

test("crash recovery, delete queued: a crash after the copy's acknowledgement ends the same", () => {
  const { rig, server } = deleteQueued();
  server.respond(rig);
  assert.equal(rig.bindingOf(G1)?.leftover?.path, COPY_MD, "the leftover is recorded");
  crashAndRecover(rig, server);
  assertDeletedEverywhere(rig, server);
});

test("crash recovery, delete queued: a crash after the copy's edit is acknowledged ends the same", () => {
  const { rig, server } = deleteQueued();
  untilPushOf(rig, server, "edit");
  server.respond(rig);
  crashAndRecover(rig, server);
  assertDeletedEverywhere(rig, server);
});

test("crash recovery, delete queued: a crash after the delete is acknowledged, before its entry arrives, ends the same", () => {
  const { rig, server } = deleteQueued();
  untilPushOf(rig, server, "delete");
  server.respond(rig);
  assert.ok(rig.bindingOf(G1)?.leftover?.after !== null, "the delete's entry backs the removal");
  assert.equal(rig.read(COPY_MD), C2, "nothing is removed before the entry reaches the device");
  crashAndRecover(rig, server);
  assertDeletedEverywhere(rig, server);
});

test("crash recovery, delete queued: a crash after the delete's entry arrives, before the leftover is removed, ends the same", () => {
  const { rig, server } = deleteQueued();
  untilPushOf(rig, server, "delete");
  server.respond(rig);
  server.respond(rig, isApplyAt(COPY_MD));
  const open = rig.open;
  assert.ok(open !== null && isApplyAt(COPY_MD)(open), "the removal follows the entry");
  assert.equal(rig.read(COPY_MD), C2);
  crashAndRecover(rig, server);
  assertDeletedEverywhere(rig, server);
});

test("crash recovery, move queued: a crash after the copy's acknowledgement ends the same", () => {
  const { rig, server } = moveQueued();
  server.respond(rig);
  assert.equal(rig.bindingOf(G1)?.leftover?.path, COPY_MD, "the leftover is recorded");
  crashAndRecover(rig, server);
  assertMovedCopy(rig, server);
});

test("crash recovery, move queued: a crash after the move is acknowledged, before its entry arrives, ends the same", () => {
  const { rig, server } = moveQueued();
  untilPushOf(rig, server, "move");
  server.respond(rig);
  assert.ok(rig.bindingOf(G1)?.leftover?.after !== null, "the move's entry backs the change");
  assert.equal(rig.read(COPY_MD), C2, "nothing changes before the entry reaches the device");
  crashAndRecover(rig, server);
  assertMovedCopy(rig, server);
});

test("crash recovery, move queued: a crash after the move's entry arrives, before the leftover ends, ends the same", () => {
  const { rig, server } = moveQueued();
  untilPushOf(rig, server, "move");
  server.respond(rig);
  server.respond(rig, isApplyAt(COPY_MD));
  const open = rig.open;
  assert.ok(open !== null && isApplyAt(COPY_MD)(open), "the change follows the entry");
  assert.equal(rig.read(COPY_MD), C2);
  crashAndRecover(rig, server);
  assertMovedCopy(rig, server);
});
