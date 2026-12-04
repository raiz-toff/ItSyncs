/**
 * Decision M (seed 776, device C): the device holds F in a folder its rules exclude, and the bytes
 * there are work the user did under the rule, which records nothing. The server's entry gives F
 * another path inside the same folder. Unchanged content stays where it is there (rule 5), but the
 * user's bytes were moved along: in seed 776 they were another file the user had put at the path, so
 * the device renamed a file the user never moved. The device moves nothing inside what it excludes.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PresentedEntry, VaultPath } from "@obsidockd/protocol";
import {
  A_MD,
  C1,
  C2,
  C3,
  entry,
  F1,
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

const IN = path("notes/copy.md");
const OUT = path("inbox/copy.md");

interface Shape {
  readonly excluded?: string;
  readonly saved?: boolean;
  readonly to?: typeof IN;
  readonly folder?: boolean;
  /** An earlier save of the file was recorded before the folder was excluded and is still queued. */
  readonly earlier?: boolean;
  /** What a fetch of F1 finds. */
  readonly current?: Current;
}

interface Current {
  readonly path: VaultPath;
  readonly content: string;
  readonly state?: "live" | "deleted";
}

function folderMove(to: typeof IN): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(101),
    file: null,
    revisions: [
      {
        file: F1,
        revision: rev("M1"),
        hash: hashOf(C1),
        size: text(C1).length,
        path: to,
        state: "live",
        changes: ["path"],
        role: "current",
      },
    ],
    members: [{ file: F1, revision: rev("M1"), fromPath: A_MD, toPath: to }],
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

/** F1 is bound at A_MD, the folder is excluded, the user saves over it, and F1's move is pulled. */
function moved(shape: Shape = {}): Rig {
  const { excluded = "notes", saved = true, to = IN, folder = false, earlier = false } = shape;
  const rig = Rig.synced().ready();
  const now = shape.current;
  if (now !== undefined) {
    rig.respondTransfer = serveContents(new Map([["M1", C1]]), { revision: rev("M1"), ...now });
  }
  if (earlier) {
    rig.vault.userSave(A_MD, text(C3));
    rig.deliverEvents();
  }
  rig.capabilities.setRules({ excludedFolders: [path(excluded)] });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
  if (saved) {
    rig.vault.userSave(A_MD, text(C2));
    rig.deliverEvents();
  }
  if (rig.state.awaiting?.kind === "push") {
    const results = rig
      .lastOps()
      .map(({ operationId }) => ({ operationId, outcome: "retry-later" as const }));
    rig.input({ kind: "response", response: pushResult(rig.counter(), results) });
  }
  if (rig.state.awaiting === null) rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.state.awaiting?.kind, "pull");
  const moves = folder
    ? folderMove(to)
    : entry({ seq: 101, kind: "move", revision: "M1", content: C1, path: to, changes: ["path"] });
  rig.input({ kind: "response", response: page(rig.counter(), [moves]) });
  rig.run();
  return rig;
}

/** The queued earlier save is sent again and acknowledged, and the device goes on. */
function acknowledgeFirst(rig: Rig): void {
  rig.answerPulls(pos(101));
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls(pos(101));
  assert.equal(rig.state.awaiting?.kind, "push");
  const results = rig.lastOps().map(({ operationId }) => ({
    operationId,
    outcome: "committed" as const,
    revision: rev("V1"),
    contentHash: hashOf(C3),
    position: pos(102),
    file: F1,
    currentPath: OUT,
  }));
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(102)) });
  rig.answerPulls(pos(102));
  rig.answerPulls(pos(102));
}

describe("decision M: a pulled move inside an excluded folder leaves the user's work there", () => {
  for (const folder of [false, true]) {
    const what = folder ? "a folder move's member" : "a file's own move";
    test(`seed 776: ${what}`, () => {
      const rig = moved({ folder });
      assert.equal(rig.read(A_MD), C2);
      assert.equal(rig.read(IN), null);
      assert.equal(rig.bindingOf(F1)?.path, A_MD);
      assert.deepEqual(rig.queue(), []);
    });
  }

  test("user-choices seed 739: also while an earlier save of the file is still queued", () => {
    const rig = moved({ earlier: true });
    assert.deepEqual([rig.read(A_MD), rig.read(IN)], [C2, null]);
    assert.equal(rig.bindingOf(F1)?.path, A_MD);
    assert.deepEqual(
      rig.queue().map((q) => q.contentHash),
      [hashOf(C3)],
    );
  });

  test("near miss: the queued save itself goes along with its file", () => {
    const rig = moved({ earlier: true, saved: false });
    assert.deepEqual([rig.read(A_MD), rig.read(IN)], [null, C3]);
  });

  test("near miss: a save in a synced folder is recorded and goes along with its file", () => {
    const rig = moved({ excluded: "archive" });
    assert.equal(rig.read(A_MD), null);
    assert.equal(rig.read(IN), C2);
  });

  // The owner's ruling of 2026-12-01 reversed the near miss that stood here: the bytes went along.
  for (const folder of [false, true]) {
    test(`owner ruling: a move out of the excluded folder leaves the work there (folder ${folder})`, () => {
      const rig = moved({ to: OUT, folder, current: { path: OUT, content: C1 } });
      assert.deepEqual([rig.read(A_MD), rig.read(OUT)], [C2, C1]);
      assert.equal(rig.bindingOf(F1)?.path, OUT);
      assert.deepEqual([rig.queue(), rig.snapshot().missing], [[], []]);
      assert.ok(rig.transfers.every((t) => t.kind === "download"));
      rig.capabilities.setRules({ excludedFolders: [] });
      rig.input({ kind: "selective-sync-changed" });
      rig.answerPulls();
      assert.deepEqual(
        rig.queue().map((q) => [q.kind, q.contentHash]),
        [["create", hashOf(C2)]],
        "once the rule ends the work is the user's own new file",
      );
    });
  }

  test("owner ruling: a file the server no longer moves is fetched without touching the work", () => {
    const rig = moved({ to: OUT, earlier: true, current: { path: OUT, content: C1 } });
    assert.deepEqual(
      [rig.read(A_MD), rig.read(OUT)],
      [C2, null],
      "an earlier save is still queued",
    );
    acknowledgeFirst(rig);
    assert.deepEqual([rig.read(A_MD), rig.read(OUT)], [C2, C1]);
    assert.equal(rig.bindingOf(F1)?.path, OUT);
    assert.deepEqual([rig.queue(), rig.snapshot().missing], [[], []]);
  });

  test("owner ruling: a delete the fetch finds leaves the work too", () => {
    const current = { path: OUT, content: C1, state: "deleted" as const };
    const rig = moved({ to: OUT, earlier: true, current });
    acknowledgeFirst(rig);
    assert.deepEqual([rig.read(A_MD), rig.read(OUT)], [C2, null]);
    assert.deepEqual([rig.queue(), rig.snapshot().missing], [[], []]);
  });

  test("near miss: content the device knows goes along with the file out of the folder", () => {
    const rig = moved({ to: OUT, saved: false, current: { path: OUT, content: C1 } });
    assert.deepEqual([rig.read(A_MD), rig.read(OUT)], [null, C1]);
    const queued = moved({ to: OUT, earlier: true, saved: false });
    assert.deepEqual([queued.read(A_MD), queued.read(OUT)], [null, C3]);
  });

  test("near miss: a save in a synced folder goes along out of it", () => {
    const rig = moved({ excluded: "archive", to: OUT });
    assert.deepEqual([rig.read(A_MD), rig.read(OUT)], [null, C2]);
  });

  test("near miss: unchanged content stays where it is under rule 5", () => {
    const rig = moved({ saved: false });
    assert.equal(rig.read(A_MD), C1);
    assert.equal(rig.read(IN), null);
  });
});
