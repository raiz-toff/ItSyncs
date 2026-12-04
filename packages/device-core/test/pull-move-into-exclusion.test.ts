/**
 * A pulled move into a folder the device excludes (owner decision H of 2026-11-22: "move it, then
 * stop syncing it"; FR-049, FR-045, machine-interface 5.5 rule 5, data-model `LocalExclusion`).
 *
 * The device excludes `archive/` and holds F1 at notes/a.md. Another device moves F1 to
 * archive/a.md. The device moves its local file there through the normal move intent, then records
 * an `excluded` exclusion at the new path and ends the binding. Later local edits stay local. The
 * local copy is never removed.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  FileId,
  OperationResult,
  PresentedEntry,
  QueueItem,
  VaultPath,
} from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  binding,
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
  type RigOptions,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

/** The marker as decision H fixes it: file, path and kind (decision I adds `pulled`). */
const markerOf = ({
  fileId,
  path: at,
  kind,
}: {
  fileId: unknown;
  path: unknown;
  kind: unknown;
}) => ({
  fileId,
  path: at,
  kind,
});
const ARCHIVE_A = path("archive/a.md");
const ARCHIVE_B = path("archive/b.md");
const NOTES_B = path("notes/b.md");
const F2 = fileId("F2");
const EXCLUDES_ARCHIVE: RigOptions = {
  capabilities: { rules: { excludedFolders: [path("archive")] } },
};

/** A synced device excluding archive/, with its start pull outstanding. */
function pulling(rig: Rig = Rig.synced(EXCLUDES_ARCHIVE)): Rig {
  rig.respondTransfer = serveContents(new Map());
  rig.boot();
  return rig;
}

/** Another device's move of F1 to `to`, as entry `at`. */
function moveOf(at: number, to: VaultPath = ARCHIVE_A, file: FileId = F1) {
  return entry({ seq: at, file, path: to, content: C1, kind: "move", changes: ["path"] });
}

function deliver(rig: Rig, entries: PresentedEntry[]): void {
  rig.input({ kind: "response", response: page(rig.counter(), entries) });
}

type Apply = Extract<DeviceEffect, { kind: "vault-apply" }>;
const applies = (rig: Rig): Apply[] =>
  rig.emitted.filter((e): e is Apply => e.kind === "vault-apply");

/** F1 is at archive/a.md holding `content`, outside the synced set: no binding, an exclusion. */
function assertLeft(rig: Rig, content = C1): void {
  assert.equal(rig.read(ARCHIVE_A), content, "the local file moved to the excluded folder");
  assert.equal(rig.read(A_MD), null, "nothing is left at the old path");
  const bound = rig.bindingOf(F1);
  assert.ok(bound === undefined || bound.tombstone === true, "the binding ended");
  assert.deepEqual(
    rig
      .snapshot()
      .exclusions.filter((e) => e.fileId === F1)
      .map(markerOf),
    [{ fileId: F1, path: ARCHIVE_A, kind: "excluded" }],
    "an exclusion at the new path",
  );
  assert.ok(!rig.snapshot().missing.some((m) => m.fileId === F1), "no missing item");
  assert.ok(!rig.snapshot().blocked.some((b) => b.fileId === F1), "no blocked item");
  assert.deepEqual(rig.snapshot().intents, []);
}

test("decision H, FR-049: a pulled move into an excluded folder moves the local file there and ends its syncing", () => {
  const rig = pulling();
  deliver(rig, [moveOf(101)]);
  assertLeft(rig);
  const moved = applies(rig).find((e) => e.intent.action === "move");
  assert.equal(moved?.intent.toPath, ARCHIVE_A, "through the normal move intent");
  assert.equal(moved?.intent.expectedSource, hashOf(C1), "the move checks the content it moves");
  assert.equal(moved?.intent.expectedTarget, "absent");
  assert.ok(!rig.transfers.some((t) => t.kind === "download"), "nothing is downloaded");
  assert.deepEqual(rig.queue(), [], "no delete or move is sent");
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
  assert.equal(rig.bindingOf(F1), undefined, "the tombstone ends once the cursor passes the move");
  assert.deepEqual(
    rig.snapshot().exclusions.find((e) => e.fileId === F1)?.pulled,
    { base: rev("R101"), baseHash: hashOf(C1) },
    "the marker names the revision held, for a later release (decision I)",
  );
});

test("decision H, FR-045: a later local edit of the file in the excluded folder stays local", () => {
  const rig = pulling();
  deliver(rig, [moveOf(101)]);
  rig.vault.userSave(ARCHIVE_A, text(C2));
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "nothing is recorded for the excluded file");
  assert.equal(rig.read(ARCHIVE_A), C2);
});

test("decision H: a later entry for the file in the excluded folder only moves its exclusion", () => {
  const rig = pulling();
  deliver(rig, [moveOf(101), moveOf(102, ARCHIVE_B)]);
  assert.equal(rig.read(ARCHIVE_A), C1, "the local copy stays where the device moved it");
  assert.equal(rig.read(ARCHIVE_B), null, "nothing is fetched into the excluded folder");
  assert.deepEqual(
    rig
      .snapshot()
      .exclusions.filter((e) => e.fileId === F1)
      .map(markerOf),
    [{ fileId: F1, path: ARCHIVE_B, kind: "excluded" }],
  );
  assert.equal(rig.bindingOf(F1), undefined);
});

test("decision H, FR-052: a page pulled again after the move skips the entries already applied", () => {
  const rig = pulling();
  const edit = entry({ seq: 101, content: C1, revision: "R101" });
  const entries = [edit, moveOf(102)];
  // The page is applied up to its last commit; the cursor commit is lost to a crash.
  rig.input(
    { kind: "response", response: page(rig.counter(), entries) },
    (e) => e.kind === "device-commit" && e.transaction.state?.cursor?.seq === 102n,
  );
  assert.equal(rig.read(ARCHIVE_A), C1);
  rig.crash();
  rig.respondTransfer = serveContents(new Map([["R101", C1]]));
  rig.boot();
  deliver(rig, entries);
  assertLeft(rig);
  assert.equal(rig.read(A_MD), null, "the earlier entry does not bring the file back");
  assert.ok(!rig.transfers.some((t) => t.kind === "download"));
});

/** The durable effects of applying the move, by index, for the crash matrix. */
const durable = (e: DeviceEffect) => e.kind === "device-commit" || e.kind === "vault-apply";

test("decision H, data-model 3.6: a crash before each durable step recovers to the same end state", () => {
  const steps = (() => {
    const rig = pulling();
    const before = rig.emitted.length;
    deliver(rig, [moveOf(101)]);
    return rig.emitted.slice(before).filter(durable).length;
  })();
  assert.ok(steps >= 4, "the intent, started, the move, the finishing commit and the cursor");
  for (let crashAt = 0; crashAt < steps; crashAt++) {
    const rig = pulling();
    let seen = 0;
    rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101)]) }, (e) => {
      if (!durable(e)) return false;
      seen++;
      return seen > crashAt;
    });
    rig.crash();
    rig.boot();
    if (rig.state.awaiting?.kind === "pull") deliver(rig, [moveOf(101)]);
    rig.answerPulls(pos(101));
    assertLeft(rig);
    assert.deepEqual(rig.queue(), [], `crash before durable step ${crashAt}: nothing queued`);
  }
});

test("decision H, FR-042, FR-050: a queued edit is still sent, the file waits, then moves with its bytes", () => {
  const rig = pulling();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [o1] = rig.queue();
  assert.ok(o1 !== undefined && o1.kind === "edit");
  deliver(rig, [moveOf(101)]);
  assert.equal(rig.read(A_MD), C2, "the user's bytes stay in place while the edit is queued");
  assert.equal(rig.read(ARCHIVE_A), null);
  const waiting = rig.bindingOf(F1);
  assert.equal(waiting?.path, A_MD);
  assert.equal(waiting?.needsCurrent, true);
  assert.equal(waiting?.tombstone, undefined);
  assert.deepEqual(
    rig.queue().map((q) => q.operationId),
    [o1.operationId],
    "the queued edit is not cleared (FR-042)",
  );
  // The edit is sent and acknowledged; the server has F1 at archive/a.md holding C2.
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R102"),
    path: ARCHIVE_A,
    content: C2,
  });
  const sent = rig.queue().find((q) => q.operationId === o1.operationId);
  assert.equal(sent?.status, "sent");
  const result: OperationResult = {
    operationId: o1.operationId,
    outcome: "committed",
    revision: rev("R102"),
    contentHash: hashOf(C2),
    position: pos(102),
    file: F1,
    currentPath: ARCHIVE_A,
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result], pos(102)) });
  rig.answerPulls(pos(102));
  assertLeft(rig, C2);
  assert.deepEqual(rig.queue(), []);
});

test("decision H, FR-050: content differing from the base is recorded as an edit first, never lost", () => {
  const rig = pulling();
  rig.vault.seedFile(A_MD, text(C2));
  deliver(rig, [moveOf(101)]);
  assert.equal(rig.read(A_MD), C2);
  const [edit] = rig.queue();
  assert.equal(edit?.kind, "edit");
  assert.equal(edit?.contentHash, hashOf(C2));
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "the file waits at its path until the edit is sent");
});

test("decision H, owner decision B, rule 2a: an occupied target keeps the file where it is with a blocked item naming the target", () => {
  const rig = Rig.synced(EXCLUDES_ARCHIVE);
  rig.vault.seedFile(ARCHIVE_A, text(C9));
  pulling(rig);
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R101"),
    path: ARCHIVE_A,
    content: C1,
  });
  deliver(rig, [moveOf(101)]);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(ARCHIVE_A), C9, "the local file at the target is not overwritten");
  assert.equal(rig.read(A_MD), C1, "the file stays at its path");
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, A_MD);
  assert.equal(f?.needsCurrent, true);
  assert.equal(f?.tombstone, undefined);
  const item = rig.snapshot().blocked.find((b) => b.fileId === F1);
  assert.equal(item?.reason, "local-obstacle");
  assert.equal(item?.path, A_MD);
  assert.equal(item?.targetPath, ARCHIVE_A);
  assert.deepEqual(rig.queue(), [], "nothing is recorded in the excluded folder");
  assert.ok(!rig.snapshot().exclusions.some((e) => e.fileId === F1), "not yet excluded");
  // The path frees: the user removes the file there. The next sync moves F1 and ends its syncing.
  rig.vault.userDelete(ARCHIVE_A);
  rig.deliverEvents();
  rig.input({ kind: "app-state", state: "network-regained" });
  rig.answerPulls(pos(101));
  assertLeft(rig);
  assert.deepEqual(rig.queue(), []);
});

test("decision H, FR-119: a missing file is not moved; it keeps its binding and missing item, and gains an exclusion", () => {
  const rig = pulling();
  rig.vault.evict(A_MD);
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R101"),
    path: ARCHIVE_A,
    content: C1,
  });
  deliver(rig, [moveOf(101)]);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(ARCHIVE_A), null, "nothing is fetched into the excluded folder");
  assert.equal(rig.read(A_MD), null);
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, A_MD, "the binding stays at the old path (FR-119)");
  assert.equal(f?.tombstone, undefined);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  assert.deepEqual(
    rig
      .snapshot()
      .exclusions.filter((e) => e.fileId === F1)
      .map(markerOf),
    [{ fileId: F1, path: ARCHIVE_A, kind: "excluded" }],
  );
  assert.ok(!rig.transfers.some((t) => t.kind === "download"), "no download for it");
  assert.deepEqual(rig.queue(), [], "no delete is sent");
});

test("decision H, FR-119: a missing file that returns is moved then and leaves the synced set", () => {
  const rig = pulling();
  rig.vault.evict(A_MD);
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R101"),
    path: ARCHIVE_A,
    content: C1,
  });
  deliver(rig, [moveOf(101)]);
  rig.answerPulls(pos(101));
  // The file returns while the app is down; the startup scan finds it (FR-119).
  rig.vault.seedFile(A_MD, text(C1));
  rig.crash();
  rig.boot();
  rig.answerPulls(pos(101));
  assertLeft(rig);
});

test("near miss: a missing file moved to a synced path is fetched there as before, with no exclusion", () => {
  const rig = pulling();
  rig.vault.evict(A_MD);
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R101"),
    path: NOTES_B,
    content: C1,
  });
  deliver(rig, [moveOf(101, NOTES_B)]);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(NOTES_B), C1);
  assert.equal(rig.bindingOf(F1)?.path, NOTES_B);
  assert.equal(rig.bindingOf(F1)?.tombstone, undefined);
  assert.ok(!rig.snapshot().exclusions.some((e) => e.fileId === F1));
});

test("near miss, rule 5: a target the device cannot represent keeps the file and its binding where they are", () => {
  const bad = path("notes/bad|name.md");
  const rig = pulling(Rig.synced({ capabilities: { unrepresentable: [bad] } }));
  deliver(rig, [moveOf(101, bad)]);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.bindingOf(F1)?.tombstone, undefined);
  assert.deepEqual(
    rig
      .snapshot()
      .exclusions.filter((e) => e.fileId === F1)
      .map(markerOf),
    [{ fileId: F1, path: bad, kind: "quarantine" }],
  );
});

test("near miss, FR-045, SP-039: a bound file already in an excluded folder is not taken out of sync by a move within it", () => {
  const options: RigOptions = { capabilities: { rules: { excludedFolders: [path("archive")] } } };
  const rig = new Rig(options);
  rig.seed([binding({ fileId: F2, path: ARCHIVE_A })]);
  rig.vault.seedFile(ARCHIVE_A, text(C1));
  rig.respondTransfer = serveContents(new Map());
  rig.boot();
  deliver(rig, [moveOf(101, ARCHIVE_B, F2)]);
  assert.equal(rig.read(ARCHIVE_A), C1, "the rule-5 path of a file whose folder became excluded");
  const f = rig.bindingOf(F2);
  assert.equal(f?.path, ARCHIVE_A);
  assert.equal(f?.tombstone, undefined);
});

test("near miss: a pulled move to a synced path keeps the binding live", () => {
  const rig = pulling();
  deliver(rig, [moveOf(101, NOTES_B)]);
  assert.equal(rig.read(NOTES_B), C1);
  assert.equal(rig.bindingOf(F1)?.path, NOTES_B);
  assert.equal(rig.bindingOf(F1)?.tombstone, undefined);
  assert.ok(!rig.snapshot().exclusions.some((e) => e.fileId === F1));
});

// Folder moves (machine-interface 5.5, "Applying a folder move").

function folderMove(
  members: readonly (readonly [FileId, VaultPath, VaultPath])[],
  at = 101,
): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(at),
    file: null,
    revisions: members.map(([file, , to]) => ({
      file,
      revision: rev(`M${file}`),
      hash: hashOf(C1),
      size: text(C1).length,
      path: to,
      state: "live" as const,
      changes: ["path" as const],
      role: "current" as const,
    })),
    members: members.map(([file, from, to]) => ({
      file,
      revision: rev(`M${file}`),
      fromPath: from,
      toPath: to,
    })),
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

test("decision H, FR-054: a folder move into an excluded folder moves each held member and ends its syncing", () => {
  const rig = pulling(Rig.synced(EXCLUDES_ARCHIVE, [binding({ fileId: F2, path: NOTES_B })]));
  deliver(rig, [
    folderMove([
      [F1, A_MD, ARCHIVE_A],
      [F2, NOTES_B, ARCHIVE_B],
    ]),
  ]);
  assertLeft(rig);
  assert.equal(rig.read(ARCHIVE_B), C1);
  assert.equal(rig.read(NOTES_B), null);
  assert.equal(rig.bindingOf(F2), undefined);
  assert.deepEqual(
    rig
      .snapshot()
      .exclusions.filter((e) => e.fileId === F2)
      .map(markerOf),
    [{ fileId: F2, path: ARCHIVE_B, kind: "excluded" }],
  );
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
});

test("decision H, FR-042: a folder-move member with a queued edit waits at its path; the other member leaves", () => {
  const rig = pulling(Rig.synced(EXCLUDES_ARCHIVE, [binding({ fileId: F2, path: NOTES_B })]));
  rig.vault.userSave(NOTES_B, text(C3));
  rig.deliverEvents();
  deliver(rig, [
    folderMove([
      [F1, A_MD, ARCHIVE_A],
      [F2, NOTES_B, ARCHIVE_B],
    ]),
  ]);
  assertLeft(rig);
  assert.equal(rig.read(NOTES_B), C3, "the edited member keeps its bytes in place");
  assert.equal(rig.read(ARCHIVE_B), null);
  const f2 = rig.bindingOf(F2);
  assert.equal(f2?.path, NOTES_B);
  assert.equal(f2?.needsCurrent, true);
  assert.equal(f2?.tombstone, undefined);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["edit", hashOf(C3)]],
  );
});

// Decision H then decision I: the rules include the folder again. The marker names the revision
// held, so the released local file is matched to the same server file and nothing is lost.

/** A held F1 a pulled move took into archive/, then the rules include archive/ again. */
function releasedAfterMove(localContent: string | null): Rig {
  const rig = pulling();
  deliver(rig, [moveOf(101)]);
  assertLeft(rig);
  if (localContent !== null) {
    rig.vault.userSave(ARCHIVE_A, text(localContent));
    rig.deliverEvents();
    assert.deepEqual(rig.queue(), [], "an edit under the rule stays local");
  }
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R101"),
    path: ARCHIVE_A,
    content: C1,
  });
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  rig.deliverEvents();
  rig.answerPulls(pos(101));
  return rig;
}

function sentCreate(rig: Rig) {
  const create = rig.queue().find((q) => q.kind === "create");
  assert.ok(create !== undefined && create.status === "sent", "the local file is sent as new");
  return create;
}

test("decisions H and I: with unchanged content the released file is bound to the same server file again", () => {
  const rig = releasedAfterMove(null);
  assert.ok(!rig.snapshot().exclusions.some((e) => e.fileId === F1), "the marker is released");
  const create = sentCreate(rig);
  assert.equal(create.contentHash, hashOf(C1));
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: create.operationId,
        outcome: "already-present",
        revision: rev("R101"),
        file: F1,
        contentHash: hashOf(C1),
        currentPath: ARCHIVE_A,
      },
    ]),
  });
  rig.answerPulls(pos(102));
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, ARCHIVE_A, "the local file is F1 again");
  assert.equal(f?.baseHash, hashOf(C1));
  assert.equal(f?.needsCurrent, false);
  assert.equal(rig.read(ARCHIVE_A), C1);
  assert.deepEqual(rig.queue(), []);
});

test("decisions H and I: with content edited under the rule both contents end on the server and the device", () => {
  const rig = releasedAfterMove(C2);
  assert.equal(rig.read(ARCHIVE_A), C2, "the edited local file is never overwritten");
  const create = sentCreate(rig);
  assert.equal(create.contentHash, hashOf(C2));
  const copyPath = path("archive/a (conflict).md");
  const COPY = fileId("FC");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: create.operationId,
        outcome: "conflict-copy",
        copy: { file: COPY, path: copyPath, revision: rev("RC") },
        contentHash: hashOf(C2),
        position: pos(102),
        file: F1,
      },
    ]),
  });
  rig.answerPulls(pos(102));
  assert.equal(rig.read(copyPath), C2, "the edit lives on as the copy");
  assert.equal(rig.bindingOf(COPY)?.path, copyPath);
  assert.equal(rig.read(ARCHIVE_A), C1, "F1's server content is fetched back to its path");
  assert.equal(rig.bindingOf(F1)?.path, ARCHIVE_A);
  assert.deepEqual(rig.queue(), []);
});

// Decision H and FR-119: a missing file's binding stays at its old path while the server's move
// into an excluded folder is recorded; lifting the exclusion lets the binding follow (seed 322).

/** F1 is bound at notes/a.md with its local file gone (a missing item), the device excludes
 * archive/, and the server's move of F1 to archive/a.md is pulled: the binding stays there. A
 * `occupier` is a held file F2 at archive/a.md. Then the rules include archive/ again. */
function missingBeforeRelease(occupier: boolean, queued: readonly QueueItem[] = []): Rig {
  const rig = pulling();
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  if (occupier) rig.vault.seedFile(ARCHIVE_A, text(C2));
  rig.store.commit({
    putMissing: [{ fileId: F1, path: A_MD, holdId: null }],
    putQueue: [...queued],
    putBindings: occupier
      ? [binding({ fileId: F2, path: ARCHIVE_A, heldContentSeq: seq(100), appliedSeq: seq(100) })]
      : [],
  });
  rig.crash();
  rig.respondTransfer = serveContents(new Map());
  rig.boot();
  deliver(rig, [moveOf(101)]);
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "decision H keeps the missing file's binding");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  rig.deliverEvents();
  return rig;
}

test("decision H, FR-119: a released missing file's binding and missing item follow to the exclusion's path", () => {
  const rig = missingBeforeRelease(false);
  assert.ok(!rig.snapshot().exclusions.some((e) => e.fileId === F1), "the marker is released");
  assert.equal(rig.bindingOf(F1)?.path, ARCHIVE_A, "the binding is where the server holds F1");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: ARCHIVE_A, holdId: null }]);
});

test("decision H, FR-119: a released missing file whose path another file occupies stays where it is", () => {
  const rig = missingBeforeRelease(true);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  assert.equal(rig.bindingOf(F2)?.path, ARCHIVE_A);
});

/** A queued operation of F1 (the device's own, not yet sent unless `status` says so). */
function queuedOf(kind: "move" | "edit", status: QueueItem["status"], at: number): QueueItem {
  return {
    operationId: `QQQQQQQQQQQQQQQQQQQQQ${at}` as never,
    position: at as never,
    kind,
    status,
    target: { kind: "file", file: F1 },
    base: rev("R100"),
    contentHash: kind === "edit" ? hashOf(C3) : null,
    contentSize: kind === "edit" ? (text(C3).length as never) : null,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: kind === "move" ? A_MD : null,
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  } as QueueItem;
}

function assertStays(rig: Rig): void {
  assert.ok(!rig.snapshot().exclusions.some((e) => e.fileId === F1), "the marker is released");
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "the user's queued move keeps the path (FR-050)");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
}

test("decision H, FR-119, FR-050: a released missing file whose own move is queued stays at the path its move named (seed 793)", () => {
  assertStays(missingBeforeRelease(false, [queuedOf("move", "recorded", 1)]));
});

test("decision H, FR-119, FR-050: a released missing file with a queued edit and a queued move stays where it is (seed 978)", () => {
  assertStays(
    missingBeforeRelease(false, [
      queuedOf("edit", "resolving", 1),
      queuedOf("move", "recorded", 2),
    ]),
  );
});
