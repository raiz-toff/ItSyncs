/**
 * A pulled move back out of a folder the device excludes (owner decision H, FR-049, data-model
 * `LocalExclusion`; seed 592 on device B).
 *
 * The device excludes `archive/`. A pulled move took F1 from notes/a.md into archive/a.md: the
 * device moved its local file there and ended the binding. A later pulled move takes F1 to a path
 * the device syncs. The device's own copy, still holding exactly the bytes it moved there, is moved
 * back with it. Left behind, the copy would be sent as a file the user made once the rules include
 * the folder. A copy the user changed, moved or removed is the user's: F1 is downloaded then.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry, VaultPath } from "@obsidockd/protocol";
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
  Rig,
  type RigOptions,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const ARCHIVE_A = path("archive/a.md");
const ARCHIVE_B = path("archive/b.md");
const NOTES_B = path("notes/b.md");
const INBOX = path("inbox.md");
const EXCLUDES_ARCHIVE: RigOptions = {
  capabilities: { rules: { excludedFolders: [path("archive")] } },
};

function pulling(rig: Rig = Rig.synced(EXCLUDES_ARCHIVE)): Rig {
  rig.respondTransfer = serveContents(
    new Map([
      ["R101", C1],
      ["R102", C1],
      ["R103", C1],
      ["R104", C2],
      ["RC", C1],
    ]),
    { revision: rev("RC"), path: INBOX, content: C1 },
  );
  rig.boot();
  return rig;
}

function moveOf(at: number, to: VaultPath, content = C1) {
  return entry({
    seq: at,
    file: F1,
    path: to,
    content,
    kind: "move",
    changes: content === C1 ? ["path"] : ["path", "content"],
  });
}

/** Delivers one page that ends at `at`, pulling first unless a pull is already outstanding. */
function deliver(rig: Rig, start: number, at: number, entries: PresentedEntry[]): void {
  if (rig.state.awaiting?.kind !== "pull") rig.input({ kind: "timer", purpose: "periodic-pull" });
  rig.input({
    kind: "response",
    response: page(rig.counter(), entries, { start: pos(start), end: pos(at), head: pos(at) }),
  });
}

/** F1 was moved into archive/ by a pulled move, as entry 101, and the cursor passed it. */
function movedIn(): Rig {
  const rig = pulling();
  deliver(rig, 100, 101, [moveOf(101, ARCHIVE_A)]);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(ARCHIVE_A), C1);
  assert.equal(rig.bindingOf(F1), undefined);
  return rig;
}

function includeAll(rig: Rig): void {
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  rig.deliverEvents();
  rig.answerPulls(pos(102));
}

const downloads = (rig: Rig) => rig.transfers.filter((t) => t.kind === "download");

/** F1 is at `at`, synced, with nothing of it left in archive/ and nothing queued, ever. */
function assertBack(rig: Rig, at: VaultPath = INBOX, content = C1): void {
  assert.equal(rig.read(at), content);
  assert.equal(rig.read(ARCHIVE_A), null, "the device's own copy went with the file");
  const bound = rig.bindingOf(F1);
  assert.equal(bound?.path, at);
  assert.equal(bound?.baseHash, hashOf(content));
  assert.equal(bound?.needsCurrent, false);
  assert.equal(bound?.tombstone, undefined);
  assert.deepEqual(rig.snapshot().exclusions, []);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(rig.snapshot().intents, []);
  assert.deepEqual(rig.queue(), []);
  includeAll(rig);
  assert.deepEqual(rig.queue(), [], "nothing is sent when the folder is included again");
}

/** F1 was fetched at inbox.md and the file at `left` is the user's: kept and sent as new. */
function assertKeptAsUsers(rig: Rig, left: VaultPath, content: string): void {
  assert.equal(rig.read(INBOX), C1, "the server's file is fetched at its path");
  assert.equal(rig.bindingOf(F1)?.path, INBOX);
  assert.equal(rig.read(left), content, "the user's file is not touched");
  assert.deepEqual(rig.queue(), []);
  includeAll(rig);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target, q.contentHash]),
    [["create", { kind: "path", path: left }, hashOf(content)]],
    "and it is sent as the user's new file when the folder is included",
  );
  assert.equal(rig.read(left), content);
}

test("decision H (seed 592): the device's own untouched copy is moved back, not downloaded", () => {
  const rig = movedIn();
  deliver(rig, 101, 102, [moveOf(102, INBOX)]);
  assert.deepEqual(downloads(rig), []);
  assertBack(rig);
});

test("decision H: the same when one page moves the file in and out again", () => {
  const rig = pulling();
  deliver(rig, 100, 102, [moveOf(101, ARCHIVE_A), moveOf(102, INBOX)]);
  assert.deepEqual(downloads(rig), []);
  assertBack(rig);
});

test("decision H: the same after a restart, and after a move within the excluded folder", () => {
  const rig = movedIn();
  rig.crash();
  rig.boot();
  deliver(rig, 101, 103, [moveOf(102, ARCHIVE_B), moveOf(103, INBOX)]);
  assert.deepEqual(downloads(rig), []);
  assertBack(rig);
});

test("decision H: a move out that also changes the content writes it over the copy at the new path", () => {
  const rig = movedIn();
  deliver(rig, 101, 104, [moveOf(104, INBOX, C2)]);
  assert.equal(downloads(rig).length, 1);
  assertBack(rig, INBOX, C2);
});

test("decision H, FR-054: a folder move out of the excluded folder moves the copy back", () => {
  const rig = movedIn();
  deliver(rig, 101, 102, [
    {
      kind: "folder-move",
      seq: seq(102),
      file: null,
      revisions: [
        {
          file: F1,
          revision: rev("R102"),
          hash: hashOf(C1),
          size: text(C1).length,
          path: INBOX,
          state: "live",
          changes: ["path"],
          role: "current",
        },
      ],
      members: [{ file: F1, revision: rev("R102"), fromPath: ARCHIVE_A, toPath: INBOX }],
      holdId: null,
      autoMerged: false,
      device: null,
      position: pos(102),
    } as unknown as PresentedEntry,
  ]);
  assert.deepEqual(downloads(rig), []);
  assertBack(rig);
});

const durable = (e: DeviceEffect) => e.kind === "device-commit" || e.kind === "vault-apply";

test("decision H, data-model 3.6: a crash before each durable step recovers to the same end state", () => {
  const steps = (() => {
    const rig = movedIn();
    const before = rig.emitted.length;
    deliver(rig, 101, 102, [moveOf(102, INBOX)]);
    return rig.emitted.slice(before).filter(durable).length;
  })();
  assert.ok(steps >= 4);
  for (let crashAt = 0; crashAt < steps; crashAt++) {
    const rig = movedIn();
    rig.input({ kind: "timer", purpose: "periodic-pull" });
    let seen = 0;
    const entries = [moveOf(102, INBOX)];
    const span = { start: pos(101), end: pos(102), head: pos(102) };
    rig.input({ kind: "response", response: page(rig.counter(), entries, span) }, (e) => {
      if (!durable(e)) return false;
      seen++;
      return seen > crashAt;
    });
    rig.crash();
    rig.boot();
    if (rig.snapshot().state.cursor?.seq === 101n) deliver(rig, 101, 102, entries);
    rig.answerPulls(pos(102));
    assertBack(rig);
    assert.deepEqual(downloads(rig), [], `crash before durable step ${crashAt}`);
  }
});

test("near miss: a copy the user edited is kept and sent as the user's new file", () => {
  const rig = movedIn();
  rig.vault.userSave(ARCHIVE_A, text(C3));
  rig.deliverEvents();
  deliver(rig, 101, 102, [moveOf(102, INBOX)]);
  assertKeptAsUsers(rig, ARCHIVE_A, C3);
});

test("near miss: a copy the user edited while the app was not running is kept and sent too", () => {
  const rig = movedIn();
  rig.vault.seedFile(ARCHIVE_A, text(C3));
  rig.crash();
  rig.boot();
  deliver(rig, 101, 102, [moveOf(102, INBOX)]);
  assertKeptAsUsers(rig, ARCHIVE_A, C3);
});

test("near miss: a copy the user renamed inside the folder stays where the user put it", () => {
  const rig = movedIn();
  rig.vault.userRename(ARCHIVE_A, ARCHIVE_B);
  rig.deliverEvents();
  deliver(rig, 101, 102, [moveOf(102, INBOX)]);
  assertKeptAsUsers(rig, ARCHIVE_B, C1);
});

test("near miss: a copy the user removed is not missed: the file is downloaded", () => {
  const rig = movedIn();
  rig.vault.userDelete(ARCHIVE_A);
  rig.deliverEvents();
  deliver(rig, 101, 102, [moveOf(102, INBOX)]);
  assert.equal(downloads(rig).length, 1);
  assert.equal(rig.read(INBOX), C1);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(rig.queue(), []);
});

test("near miss: a file the user made with the same bytes after removing the copy is the user's", () => {
  const rig = movedIn();
  rig.vault.userDelete(ARCHIVE_A);
  rig.deliverEvents();
  rig.vault.userSave(ARCHIVE_A, text(C1));
  rig.deliverEvents();
  deliver(rig, 101, 102, [moveOf(102, INBOX)]);
  assertKeptAsUsers(rig, ARCHIVE_A, C1);
});

test("near miss: the same after the user renamed the folder the copy is in", () => {
  const rig = pulling();
  const copy = path("archive/sub/a.md");
  deliver(rig, 100, 101, [moveOf(101, copy)]);
  rig.answerPulls(pos(101));
  rig.vault.userRenameFolder(path("archive/sub"), path("archive/old"));
  rig.deliverEvents();
  rig.vault.userSave(copy, text(C1));
  rig.deliverEvents();
  deliver(rig, 101, 102, [moveOf(102, INBOX)]);
  assert.equal(downloads(rig).length, 1);
  assert.equal(rig.read(copy), C1, "the user's file stays");
  assert.equal(rig.read(path("archive/old/a.md")), C1);
  assert.equal(rig.read(INBOX), C1);
});

test("near miss: a file of the user's at the path of a file the device never held there is never moved", () => {
  const rig = pulling();
  rig.vault.userSave(ARCHIVE_B, text(C1));
  rig.deliverEvents();
  const of = (at: number, to: VaultPath, kind: "create" | "move") =>
    entry({ seq: at, file: F2, path: to, content: C1, kind });
  deliver(rig, 100, 101, [of(101, ARCHIVE_B, "create")]);
  deliver(rig, 101, 102, [of(102, INBOX, "move")]);
  assert.equal(downloads(rig).length, 1);
  assert.equal(rig.read(ARCHIVE_B), C1, "the user's file stays though the bytes are the same");
  assert.equal(rig.read(INBOX), C1);
});

test("near miss: another file the user moved onto the copy's path is not taken for the copy", () => {
  const rig = pulling(Rig.synced(EXCLUDES_ARCHIVE, [binding({ fileId: F2, path: NOTES_B })]));
  deliver(rig, 100, 101, [moveOf(101, ARCHIVE_A)]);
  rig.answerPulls(pos(101));
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(ARCHIVE_A, ARCHIVE_B);
  rig.vault.userRename(NOTES_B, ARCHIVE_A);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.movedOutOfSyncedSet]),
    [["delete", true]],
  );
  rig.input({ kind: "app-state", state: "network-regained" });
  deliver(rig, 101, 102, [moveOf(102, INBOX)]);
  assert.equal(rig.read(ARCHIVE_A), C1, "F2's local file stays where the user put it");
  assert.equal(rig.read(ARCHIVE_B), C1);
  assert.equal(rig.read(INBOX), C1);
});

test("rule 2a: a target a local file occupies leaves the copy where it is until the path is free", () => {
  const rig = movedIn();
  rig.vault.seedFile(INBOX, text(C9));
  deliver(rig, 101, 102, [moveOf(102, INBOX)]);
  assert.equal(rig.read(INBOX), C9, "the local file is not overwritten");
  assert.equal(rig.read(ARCHIVE_A), C1);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assert.equal(rig.snapshot().blocked.find((b) => b.fileId === F1)?.targetPath, INBOX);
});

test("near miss: a later delete of the file leaves the copy, which is never removed", () => {
  const rig = movedIn();
  deliver(rig, 101, 102, [
    entry({ seq: 102, file: F1, path: ARCHIVE_A, state: "deleted", content: C1 }),
  ]);
  assert.equal(rig.read(ARCHIVE_A), C1);
  assert.equal(rig.read(A_MD), null);
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("INV-6 (seed 570): binding the copy again applies no entry, once the cursor passed the move in", () => {
  const rig = movedIn();
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  const span = { start: pos(101), end: pos(102), head: pos(102) };
  rig.input(
    { kind: "response", response: page(rig.counter(), [moveOf(102, INBOX)], span) },
    (e) => e.kind === "vault-hash" && e.path === ARCHIVE_A && rig.bindingOf(F1) !== undefined,
  );
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, ARCHIVE_A);
  assert.equal(f?.appliedSeq, 0n);
  assert.equal(f?.heldContentSeq, 101n);
  assert.equal(f?.needsCurrent, false);
  rig.run();
  assertBack(rig);
  assert.equal(rig.bindingOf(F1)?.appliedSeq, 102n);
});
