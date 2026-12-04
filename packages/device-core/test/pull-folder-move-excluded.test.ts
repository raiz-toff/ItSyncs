/**
 * A pulled folder move of a file the device holds only as an exclusion (FR-049, data-model
 * `LocalExclusion` "Conditions change", INV-1). A member with no binding is decided as a single
 * file's entry is: when the device can hold the member's new revision, the exclusion ends and the
 * file is fetched; otherwise the exclusion follows the file to its new path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, PresentedEntry, VaultPath } from "@obsidockd/protocol";
import {
  binding,
  C1,
  C2,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const X1 = fileId("X1");
const F2 = fileId("F2");
const DAILY_C = path("daily/c.md");
const ARCHIVE_C = path("archive/c.md");
const DAILY_D = path("daily/d.md");
const ARCHIVE_D = path("archive/d.md");

function folderEntry(
  members: readonly (readonly [FileId, VaultPath, VaultPath, string])[],
  at = 101,
): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(at),
    file: null,
    revisions: members.map(([file, , to, content]) => ({
      file,
      revision: rev(`M${file}`),
      hash: hashOf(content),
      size: text(content).length,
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

/** A device that excludes `excluded` and holds X1 only as an exclusion at daily/c.md. */
function excludedRig(excluded: string[]): Rig {
  const rig = new Rig({
    capabilities: { rules: { excludedFolders: excluded.map((p) => path(p)) } },
  });
  rig.seed([binding({ fileId: F2, path: DAILY_D })]);
  rig.store.commit({
    putExclusions: [{ fileId: X1, path: DAILY_C, kind: "excluded" }],
  });
  rig.vault.seedFile(DAILY_D, text(C1));
  rig.respondTransfer = serveContents(new Map([[`M${X1}`, C2]]), {
    revision: rev(`M${X1}`),
    path: ARCHIVE_C,
    content: C2,
  });
  rig.boot();
  return rig;
}

test("FR-049, INV-1: a folder move takes an excluded file out of the excluded folder, so it is fetched at its new path", () => {
  const rig = excludedRig(["daily/c.md"]);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [folderEntry([[X1, DAILY_C, ARCHIVE_C, C2]])]),
  });
  rig.answerPulls();
  const snapshot = rig.snapshot();
  assert.ok(
    !snapshot.exclusions.some((e) => e.fileId === X1),
    "the exclusion ends once the device can hold the file",
  );
  const bound = rig.bindingOf(X1);
  assert.equal(bound?.path, ARCHIVE_C);
  assert.equal(rig.read(ARCHIVE_C), C2, "the file is fetched at its new path");
  assert.equal(bound?.baseHash, hashOf(C2));
  assert.equal(bound?.needsCurrent, false);
  assert.equal(snapshot.state.cursor?.seq, 101n);
  assert.deepEqual(rig.queue(), []);
});

test("data-model LocalExclusion: a folder move between two excluded folders moves the exclusion", () => {
  const rig = excludedRig(["daily/c.md", "archive"]);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [folderEntry([[X1, DAILY_C, ARCHIVE_C, C2]])]),
  });
  rig.answerPulls();
  const snapshot = rig.snapshot();
  assert.deepEqual(
    snapshot.exclusions.filter((e) => e.fileId === X1),
    [
      {
        fileId: X1,
        path: ARCHIVE_C,
        kind: "excluded",
        pulled: { base: rev(`M${X1}`), baseHash: hashOf(C2) },
      },
    ],
  );
  assert.equal(rig.bindingOf(X1), undefined);
  assert.equal(rig.read(ARCHIVE_C), null);
  assert.ok(!rig.transfers.some((t) => t.kind === "download"));
  assert.equal(snapshot.state.cursor?.seq, 101n);
});

test("FR-054: an excluded member and a bound member of one folder move are each decided", () => {
  const rig = excludedRig(["daily/c.md"]);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      folderEntry([
        [X1, DAILY_C, ARCHIVE_C, C2],
        [F2, DAILY_D, ARCHIVE_D, C1],
      ]),
    ]),
  });
  rig.answerPulls();
  assert.equal(rig.read(ARCHIVE_D), C1, "the bound member moves");
  assert.equal(rig.bindingOf(F2)?.path, ARCHIVE_D);
  assert.equal(rig.read(ARCHIVE_C), C2, "the excluded member is fetched");
  assert.equal(rig.bindingOf(X1)?.path, ARCHIVE_C);
  assert.ok(!rig.snapshot().exclusions.some((e) => e.fileId === X1));
});
