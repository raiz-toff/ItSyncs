/**
 * FR-049 rule 5 and decision H (seed 5959 cut to 64 actions, mixed-version, device B). The device's
 * rules exclude archive/. It holds F1's older bytes there, its own copy from a pulled move in or a
 * file still bound there, when an edit of F1 arrives: the content is kept back and only recorded as
 * excluded. A pulled folder move then takes F1 out. A move carries no content, so the device moved
 * its older bytes and never asked for the newer revision. It now fetches the current revision.
 *
 * Near misses: a folder move of a file whose content the device holds fetches nothing, and one to
 * another excluded folder keeps the record and fetches nothing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry, VaultPath } from "@obsidockd/protocol";
import {
  binding,
  C1,
  C2,
  entry,
  F1,
  hashOf,
  page,
  path,
  pos,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const ARCHIVE_A = path("archive/a.md");
const INBOX = path("inbox.md");
const OLD = path("old/a.md");

const RULES = { rules: { excludedFolders: [path("archive"), path("old")] } };

/** The device holds F1 at notes/a.md, or at `at` when named. */
function rig(at?: VaultPath): Rig {
  const r =
    at === undefined ? Rig.synced({ capabilities: RULES }) : new Rig({ capabilities: RULES });
  if (at !== undefined) {
    r.seed([binding({ fileId: F1, path: at })]);
    r.vault.seedFile(at, text(C1));
  }
  r.respondTransfer = serveContents(
    new Map([
      ["R102", C2],
      ["R101", C2],
      ["R103", C2],
      ["RC", C2],
    ]),
    { revision: rev("RC"), path: INBOX, content: C2 },
  );
  r.boot();
  return r;
}

function deliver(r: Rig, start: number, entries: PresentedEntry[]): void {
  if (r.state.awaiting?.kind !== "pull") r.input({ kind: "timer", purpose: "periodic-pull" });
  const end = pos(start + entries.length);
  r.input({
    kind: "response",
    response: page(r.counter(), entries, { start: pos(start), end, head: end }),
  });
  r.answerPulls(end);
}

const edit = (at = 102) =>
  entry({ seq: at, file: F1, path: ARCHIVE_A, content: C2, kind: "edit", changes: ["content"] });
const moveIn = entry({ seq: 101, file: F1, path: ARCHIVE_A, content: C1, kind: "move" });

function folderMove(to: VaultPath, content: string, at = 103): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(at),
    file: null,
    revisions: [
      {
        file: F1,
        revision: rev(`R${at}`),
        hash: hashOf(content),
        size: text(content).length,
        path: to,
        state: "live",
        changes: ["path"],
        role: "current",
      },
    ],
    members: [{ file: F1, revision: rev(`R${at}`), fromPath: ARCHIVE_A, toPath: to }],
    holdId: null,
    autoMerged: false,
    device: null,
    position: pos(at),
  } as unknown as PresentedEntry;
}

const downloads = (r: Rig) => r.transfers.filter((t) => t.kind === "download");

function assertCurrent(r: Rig): void {
  assert.equal(r.read(INBOX), C2, "the server's current content is fetched");
  assert.equal(r.read(ARCHIVE_A), null);
  assert.equal(r.bindingOf(F1)?.path, INBOX);
  assert.equal(r.bindingOf(F1)?.baseHash, hashOf(C2));
  assert.equal(r.bindingOf(F1)?.needsCurrent, false);
  assert.deepEqual(r.snapshot().exclusions, []);
  assert.deepEqual(r.queue(), []);
}

test("seed 5959: the device's own copy moved out again takes the edit it was told of meanwhile", () => {
  const r = rig();
  deliver(r, 100, [moveIn, edit(), folderMove(INBOX, C2)]);
  assertCurrent(r);
});

test("seed 5959: the same for a file still bound in the excluded folder", () => {
  const r = rig(ARCHIVE_A);
  deliver(r, 100, [edit(101), folderMove(INBOX, C2, 102)]);
  assertCurrent(r);
});

test("near miss: a folder move of content the device holds fetches nothing", () => {
  const r = rig();
  deliver(r, 100, [moveIn]);
  deliver(r, 101, [folderMove(INBOX, C1, 102)]);
  assert.deepEqual(downloads(r), []);
  assert.equal(r.read(INBOX), C1);
  assert.equal(r.bindingOf(F1)?.needsCurrent, false);
});

test("near miss: a folder move to another excluded folder keeps the record and fetches nothing", () => {
  const r = rig();
  deliver(r, 100, [moveIn]);
  deliver(r, 101, [edit(), folderMove(OLD, C2)]);
  assert.deepEqual(downloads(r), []);
  assert.deepEqual(
    r.snapshot().exclusions.map((e) => [e.fileId, e.path]),
    [[F1, OLD]],
  );
  assert.equal(r.read(ARCHIVE_A), C1);
});
