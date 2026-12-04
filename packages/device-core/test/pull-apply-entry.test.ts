/** Applying a pull entry, rules 0 to 4 (T102: FR-049, FR-050, FR-052, FR-136). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  entry,
  F1,
  hashOf,
  page,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;
const CONTENTS = new Map([
  ["R101", C3],
  ["R102", C2],
]);

/** A booted device with its start pull outstanding. */
function pulling(rig = Rig.synced()): Rig {
  rig.respondTransfer = serveContents(CONTENTS);
  rig.boot();
  assert.equal(rig.lastSent().kind, "pull");
  return rig;
}

/** Delivers due vault events as inputs without performing anything. */
function queueEvents(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

test("rule 0, SP-384: an entry waits for the recording in progress and the events received before it", () => {
  const rig = pulling();
  rig.vault.userSave(A_MD, text(C2));
  queueEvents(rig);
  // The pull's page arrives while C2 is being hashed.
  const counter = rig.counter();
  rig.run(isKind("hash-content"));
  rig.vault.userSave(A_MD, text(C1));
  queueEvents(rig);
  rig.step({ kind: "response", response: page(counter, [entry({ seq: 101, content: C3 })]) });
  assert.ok(rig.state.pendingResponse !== null, "the page waits for the lane");
  rig.run();
  const queue = rig.queue();
  assert.equal(queue[0]?.contentHash, hashOf(C2));
  assert.deepEqual(queue[0]?.base, rev("R1"), "the edit holding C2 names base R1");
  assert.equal(queue[1]?.contentHash, hashOf(C1), "the revert is recorded too");
  assert.equal(rig.read(A_MD), C1, "C3 does not replace local work");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
});

test("rule 0, SP-385: a delete during a hash is queued, with the edit, before the entry applies", () => {
  const rig = pulling();
  rig.vault.userSave(A_MD, text(C2));
  queueEvents(rig);
  const counter = rig.counter();
  rig.run(isKind("hash-content"));
  rig.vault.userDelete(A_MD);
  queueEvents(rig);
  rig.step({ kind: "response", response: page(counter, [entry({ seq: 101, content: C3 })]) });
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["edit", "delete"],
  );
  assert.equal(rig.read(A_MD), null, "the entry does not bring the file back");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
});

test("rule 1, SP-053: an entry already applied, or the device's own acknowledged revision, is skipped", () => {
  {
    const rig = Rig.synced();
    rig.store.commit({ putBindings: [binding({ fileId: F1, path: A_MD, appliedSeq: seq(101) })] });
    pulling(rig);
    const before = rig.emitted.length;
    rig.input({
      kind: "response",
      response: page(rig.counter(), [entry({ seq: 101, content: C3 })]),
    });
    assert.ok(
      !rig.emitted.slice(before).some((e) => e.kind === "vault-hash" || e.kind === "transfer"),
    );
    assert.equal(rig.read(A_MD), C1);
  }
  {
    const rig = Rig.synced();
    rig.store.commit({
      putBindings: [
        binding({
          fileId: F1,
          path: A_MD,
          lastAck: { revisionId: "R101" as never, seq: seq(101) },
          heldContentSeq: seq(101),
        }),
      ],
    });
    pulling(rig);
    rig.input({
      kind: "response",
      response: page(rig.counter(), [entry({ seq: 101, content: C1 })]),
    });
    assert.equal(rig.read(A_MD), C1, "the local file is not rewritten");
    assert.deepEqual(rig.queue(), [], "and no edit is recorded");
  }
});

test("rule 1c, FR-119: a file with a missing item stays missing; a delete clears the item", () => {
  {
    const rig = Rig.synced();
    rig.store.commit({ putMissing: [{ fileId: F1, path: A_MD, holdId: "H1" as never }] });
    rig.vault.evict(A_MD);
    pulling(rig);
    rig.input({
      kind: "response",
      response: page(rig.counter(), [entry({ seq: 101, content: C3 })]),
    });
    assert.equal(rig.read(A_MD), null);
    assert.equal(rig.snapshot().missing.length, 1);
    assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
    assert.equal(rig.snapshot().state.cursor?.seq, 101n);
  }
  {
    const rig = Rig.synced();
    rig.store.commit({ putMissing: [{ fileId: F1, path: A_MD, holdId: "H1" as never }] });
    rig.vault.evict(A_MD);
    pulling(rig);
    rig.input({
      kind: "response",
      response: page(rig.counter(), [entry({ seq: 101, state: "deleted" })], {
        end: pos(100),
        more: true,
        head: pos(101),
      }),
    });
    assert.deepEqual(rig.snapshot().missing, []);
    assert.equal(rig.bindingOf(F1)?.tombstone, true);
  }
});

test("rule 2, SP-050: differing local content is recorded as an edit before the entry, and kept", () => {
  const rig = Rig.synced().ready();
  rig.respondTransfer = serveContents(CONTENTS);
  // The file changes with no event reaching the core, so nothing is queued.
  rig.vault.seedFile(A_MD, text(C2));
  rig.input({
    kind: "hint",
    hint: { kind: "hint", vault: "vault-1", epoch: "e" as never, head: 101n as never },
  });
  assert.equal(rig.lastSent().kind, "pull");
  assert.deepEqual(rig.queue(), []);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C3 })]),
  });
  const [edit] = rig.queue();
  assert.equal(edit?.kind, "edit");
  assert.equal(edit?.contentHash, hashOf(C2));
  assert.deepEqual(edit?.base, rev("R1"));
  assert.equal(rig.read(A_MD), C2, "a pull never overwrites an unacknowledged edit");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
});

/** A ready device whose edit to C2 was answered `retry-later`, with the following pull outstanding. */
function deferredEdit(): Rig {
  const rig = Rig.synced().ready();
  rig.respondTransfer = serveContents(CONTENTS);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.input({
    kind: "response",
    response: {
      kind: "push-result",
      version: 1,
      epoch: "11111111-1111-4111-8111-111111111111" as never,
      signedEpoch: null,
      requestCounter: rig.counter(),
      results: rig.lastOps().map((op) => ({
        operationId: op.operationId,
        outcome: "retry-later" as const,
        reason: "busy",
      })),
      seen: pos(100),
    },
  });
  assert.equal(rig.state.awaiting?.kind, "pull");
  return rig;
}

test("rule 3, SP-048: an unacknowledged edit keeps local content; the cursor passes, marked needsCurrent", () => {
  const rig = deferredEdit();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C3 })]),
  });
  assert.equal(rig.read(A_MD), C2);
  assert.equal(rig.queue().length, 1);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assert.equal(rig.bindingOf(F1)?.appliedSeq, 101n);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
});

test("rule 3, SP-051: a delete entry over an unacknowledged edit keeps the file and the edit", () => {
  const rig = deferredEdit();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, state: "deleted" })]),
  });
  assert.equal(rig.read(A_MD), C2);
  assert.equal(rig.queue().length, 1);
});

test("rule 3, FR-050: a move over an unacknowledged edit carries the local content to the new path", () => {
  const rig = deferredEdit();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, content: C3, path: B_MD, changes: ["content", "path"] }),
    ]),
  });
  assert.equal(rig.queue().length, 1);
  assert.equal(rig.read(B_MD), C2);
  assert.equal(rig.read(A_MD), null);
  const b = rig.bindingOf(F1);
  assert.equal(b?.path, B_MD);
  assert.deepEqual(b?.base, rev("R1"), "the base still names the content the edit was made on");
  assert.equal(b?.needsCurrent, true);
  assert.deepEqual(
    rig.queue(),
    rig.queue().filter((q) => q.kind === "edit"),
    "the carried file records no move",
  );
});

test("rule 4: an entry older than the content held changes no content; its path change still applies", () => {
  const rig = Rig.synced();
  rig.store.commit({
    putBindings: [
      binding({ fileId: F1, path: A_MD, heldContentSeq: seq(105), appliedSeq: seq(100) }),
    ],
  });
  pulling(rig);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, content: C3, path: B_MD, changes: ["content", "path"] }),
    ]),
  });
  assert.equal(rig.read(B_MD), C1, "the newer content held is kept, and the path change applied");
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C1));
  assert.ok(!rig.transfers.some((t) => t.kind === "download"));
});

test("rule 4, FR-052: a path change older than an acknowledged later revision is not applied", () => {
  const rig = Rig.synced();
  rig.store.commit({
    putBindings: [
      binding({
        fileId: F1,
        path: A_MD,
        heldContentSeq: seq(105),
        lastAck: { revisionId: "R105" as never, seq: seq(105) },
      }),
    ],
  });
  pulling(rig);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, content: C1, path: B_MD, changes: ["path"] }),
    ]),
  });
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.read(B_MD), null);
  assert.equal(rig.bindingOf(F1)?.appliedSeq, 101n);
});

test("rule 2, FR-050: a new file at the path of a file whose delete waits is not this file's edit", () => {
  // Review P3-M1: the entry used to ask for the same empty recording again and again.
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  const del = rig.queue().find((item) => item.kind === "delete");
  assert.ok(del !== undefined);
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  // The delete is deferred, and a pull goes before the create is sent.
  const deferred = { operationId: del.operationId, outcome: "retry-later", reason: "busy" };
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [deferred as OperationResult], pos(100)),
  });
  assert.equal(rig.state.awaiting?.kind, "pull");
  const before = rig.emitted.length;
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })], { end: pos(101) }),
  });
  const reads = rig.emitted.slice(before).filter(isKind("vault-read")).length;
  assert.ok(reads <= 1, `the new file is read at most once, not ${reads} times`);
  assert.equal(rig.read(A_MD), C3, "the user's new file is kept");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true, "rule 3: F1 waits for its delete");
  assert.equal(rig.bindingOf(F1)?.appliedSeq, 101n);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n, "the page is applied");
  assert.deepEqual(
    rig.queue().map((item) => item.kind),
    ["delete", "create"],
    "the delete stays queued, and nothing records C3 as an edit of F1",
  );
});

test("rule 2, FR-050: a retry whose recording committed nothing goes on to rule 3", () => {
  const rig = pulling();
  // The user's saves reach the vault, and their events are held back from the device.
  rig.vault.userSave(A_MD, text(C2));
  const before = rig.emitted.length;
  rig.step({ kind: "response", response: page(rig.counter(), [entry({ seq: 101, content: C3 })]) });
  rig.run(isKind("vault-read"));
  // When rule 2's recording reads the file, it holds the base content again...
  rig.vault.userSave(A_MD, text(C1));
  rig.run(isKind("vault-hash"));
  // ...and it differs once more when the entry is decided again.
  rig.vault.userSave(A_MD, text(C2));
  rig.run(() => rig.state.page === null);
  const reads = rig.emitted.slice(before).filter(isKind("vault-read")).length;
  assert.equal(reads, 1, "the entry asks for one recording only");
  assert.equal(rig.read(A_MD), C2, "C3 does not replace local work");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  // The held-back events, or the fetch of the current revision, record C2 as usual.
  rig.run();
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
  queueEvents(rig);
  rig.run();
  assert.ok(rig.queue().some((item) => item.kind === "edit" && item.contentHash === hashOf(C2)));
});
