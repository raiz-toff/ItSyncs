/**
 * Pull entries about held deletes (T133: machine-interface 5.5 rules 1a, 1b and 1c; FR-036,
 * FR-037, FR-119).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HoldId, PresentedEntry } from "@obsidockd/protocol";
import {
  A_MD,
  C1,
  C3,
  entry,
  F1,
  page,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const H1 = "H1" as HoldId;

/** An entry that names a file and carries no revision, as the server journals it. */
function note(
  kind: "conflict-note" | "hold-resolved",
  at: number,
  holdId: HoldId | null,
): PresentedEntry {
  return {
    kind,
    seq: seq(at),
    file: F1,
    revisions: [],
    members: [],
    holdId,
    autoMerged: false,
    envelope: null,
  };
}

/** A ready device whose delete of F was held: F is missing locally, under hold H1. */
function heldRig(): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op?.kind === "delete");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: op.operationId, outcome: "delete-held", holdId: H1, file: F1 },
    ]),
  });
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: H1 }]);
  return rig;
}

function pull(rig: Rig, entries: PresentedEntry[]): void {
  const last = entries[entries.length - 1];
  rig.input({
    kind: "response",
    response: page(rig.counter(), entries, { end: pos(last?.seq ?? 100) }),
  });
}

test("rule 1a, FR-037, FR-119: a hold-resolved entry clears the missing item and the file is downloaded", () => {
  const rig = heldRig();
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R1"), path: A_MD, content: C1 });
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  pull(rig, [note("hold-resolved", 101, H1)]);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.read(A_MD), C1, "the restored file is written again");
  const bound = rig.bindingOf(F1);
  assert.equal(bound?.needsCurrent, false);
  assert.equal(bound?.appliedSeq, 101n, "the rule writes appliedSeq with its binding change");
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
});

test("rule 1a, FR-037: a conflict note naming the hold clears the missing item and downloads the kept file", () => {
  const rig = heldRig();
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R3"), path: A_MD, content: C3 });
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  pull(rig, [note("conflict-note", 101, H1)]);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.read(A_MD), C3);
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("R3"));
});

test("rule 1b, FR-036: any other conflict note changes no file and no binding", () => {
  {
    const rig = Rig.synced().ready();
    const before = rig.bindingOf(F1);
    const transfers = rig.transfers.length;
    rig.input({ kind: "timer", purpose: "periodic-pull" });
    pull(rig, [note("conflict-note", 101, null)]);
    assert.deepEqual(rig.bindingOf(F1), before);
    assert.equal(rig.read(A_MD), C1);
    assert.equal(rig.transfers.length, transfers, "nothing is downloaded");
    assert.equal(rig.snapshot().state.cursor?.seq, 101n, "the entry is passed");
  }
  {
    // A note naming no hold leaves a held missing item as it is.
    const rig = heldRig();
    rig.input({ kind: "timer", purpose: "periodic-pull" });
    pull(rig, [note("conflict-note", 101, null)]);
    assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: H1 }]);
    assert.equal(rig.read(A_MD), null);
  }
});

test("rule 1a: a note for another hold leaves this missing item alone", () => {
  const rig = heldRig();
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  pull(rig, [note("hold-resolved", 101, "H2" as HoldId)]);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: H1 }]);
  assert.equal(rig.read(A_MD), null);
});

test("rule 1a: a device with no missing item for the hold changes nothing", () => {
  const rig = Rig.synced().ready();
  const before = rig.bindingOf(F1);
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  pull(rig, [note("hold-resolved", 101, H1)]);
  assert.deepEqual(rig.bindingOf(F1), before);
  assert.equal(rig.read(A_MD), C1);
});

test("rule 1: a note already applied is skipped", () => {
  const rig = heldRig();
  // The binding has applied 101 already, so a replayed note at 101 is skipped.
  const bound = rig.bindingOf(F1);
  assert.ok(bound !== undefined);
  rig.store.commit({ putBindings: [{ ...bound, appliedSeq: seq(101) }] });
  rig.crash();
  rig.boot();
  pull(rig, [note("hold-resolved", 101, H1)]);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: H1 }]);
});

test("rule 1c, FR-119: an entry for a held missing file keeps it missing; a delete ends it", () => {
  {
    const rig = heldRig();
    rig.input({ kind: "timer", purpose: "periodic-pull" });
    pull(rig, [entry({ seq: 101, content: C3 })]);
    assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: H1 }]);
    assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
    assert.equal(rig.read(A_MD), null, "not downloaded while the hold is unresolved");
  }
  {
    const rig = heldRig();
    rig.input({ kind: "timer", purpose: "periodic-pull" });
    pull(rig, [entry({ seq: 101, state: "deleted" })]);
    assert.deepEqual(rig.snapshot().missing, []);
    assert.equal(rig.bindingOf(F1), undefined, "the binding ends once the cursor passes it");
  }
});

test("decisions Z, AA (seed 2603): after a hold is resolved, what the user saves at the path before the download is another file", () => {
  const rig = heldRig();
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R1"), path: A_MD, content: C1 });
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  const response = page(rig.counter(), [note("hold-resolved", 101, H1)], { end: pos(101) });
  const download = rig.input({ kind: "response", response }, (e) => e.kind === "transfer");
  assert.equal(download?.kind, "transfer");
  const f = rig.bindingOf(F1);
  assert.ok(f?.needsCurrent && f.heldContentSeq === 0n && f.lastAck === null, "nothing is held");
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: A_MD }]],
    "a new file, no edit of the restored one",
  );
  assert.equal(rig.read(A_MD), C3);
});
