/**
 * Security review, finding S1: a hostile or broken server names, in the answer to a download, a
 * `current` path that the device cannot hold or must keep to itself (a hidden folder such as
 * `.obsidian`, or a path that leaves the vault). The entry's own path is checked (rule 5), but the
 * write lands at `current.path`, which nothing checks. A folder move's `members[].toPath` is not checked
 * either, so a note the device holds is moved there.
 *
 * Fixed by `unsafeServerPath` (pull/apply-entry.ts), asked for every path a response names.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry, Response, TransferRequest, VaultPath } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  E1,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  type RigOptions,
  rev,
  seq,
  text,
} from "./harness.js";

const G1 = fileId("G1");
/** Where a plugin would be loaded from. The plugin keeps every hidden path to the device. */
const HIDDEN = path(".obsidian/plugins/evil/main.js");
/** Outside the vault folder. */
const OUTSIDE = path("../outside.md");

/** Answers every download with the content asked for, but says the file is now at `where`. */
function lyingServer(where: VaultPath) {
  return (request: TransferRequest): Response | null => {
    if (request.kind !== "download") return null;
    const bytes = text(C2);
    return {
      kind: "download",
      version: 1,
      epoch: E1,
      signedEpoch: null,
      requestCounter: null,
      hash: hashOf(C2),
      offset: 0,
      totalSize: bytes.length,
      bytes: Buffer.from(bytes).toString("base64"),
      current: { revision: rev("R101"), path: where, state: "live" },
    };
  };
}

function rigFor(where: VaultPath): Rig {
  // As the plugin's capabilities say: a hidden path, or one that leaves the vault, cannot be held.
  const options: RigOptions = { capabilities: { unrepresentable: [HIDDEN, OUTSIDE] } };
  const rig = Rig.synced(options);
  rig.respondTransfer = lyingServer(where);
  rig.boot();
  return rig;
}

function writtenPaths(rig: Rig): string[] {
  return rig.emitted.flatMap((effect) =>
    effect.kind === "vault-apply"
      ? [
          effect.intent.path,
          effect.intent.toPath ?? "",
          ...(effect.intent.steps ?? []).map((step) => step.toPath),
        ]
      : [],
  );
}

for (const where of [HIDDEN, OUTSIDE]) {
  test(`S1 security: a new file is never written at a download's current path ${where}`, () => {
    const rig = rigFor(where);
    rig.input({
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, file: G1, path: path("notes/g.md"), content: C2, kind: "create" }),
      ]),
    });
    assert.ok(!writtenPaths(rig).includes(where), `an intent names ${where}`);
    assert.equal(rig.read(where), null, `the device wrote ${where}`);
  });

  test(`S1 security: a held file is never moved to a download's current path ${where}`, () => {
    const rig = rigFor(where);
    rig.input({
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, file: F1, content: C2, path: B_MD, changes: ["content", "path"] }),
      ]),
    });
    assert.ok(!writtenPaths(rig).includes(where), `an intent names ${where}`);
    assert.equal(rig.read(where), null, `the device wrote ${where}`);
  });
}

/** A folder move from the server that moves F1, which the device holds unchanged, to `where`. */
function folderMoveTo(where: VaultPath): PresentedEntry {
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
        path: where,
        state: "live",
        changes: ["path"],
        role: "current",
      },
    ],
    members: [{ file: F1, revision: rev("M1"), fromPath: A_MD, toPath: where }],
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

for (const where of [HIDDEN, OUTSIDE]) {
  test(`S1 security: a folder move never moves a held file to ${where}`, () => {
    const rig = rigFor(where);
    rig.input({ kind: "response", response: page(rig.counter(), [folderMoveTo(where)]) });
    assert.ok(!writtenPaths(rig).includes(where), `an intent names ${where}`);
    assert.equal(rig.read(where), null, `the device moved a note to ${where}`);
  });
}

// The same with no help from the capabilities: the path rules alone refuse the path.

const SETTINGS = path(".obsidian/app.json");

function plainRig(where: VaultPath, needsCurrent = false): Rig {
  const rig = new Rig({ paths: new ScriptedPathPolicy({ outsideSyncedSet: [".obsidian"] }) });
  rig.seed([binding({ fileId: F1, path: A_MD, needsCurrent })]);
  rig.vault.seedFile(A_MD, text(C1));
  rig.respondTransfer = lyingServer(where);
  rig.boot();
  return rig;
}

for (const where of [SETTINGS, OUTSIDE]) {
  test(`S1: by the path rules alone, a download's current path ${where} is not followed, for a new file or a held one`, () => {
    for (const held of [false, true]) {
      const rig = plainRig(where);
      const made = held
        ? entry({ seq: 101, file: F1, content: C2, path: B_MD, changes: ["content", "path"] })
        : entry({ seq: 101, file: G1, path: path("notes/g.md"), content: C2, kind: "create" });
      rig.input({ kind: "response", response: page(rig.counter(), [made]) });
      assert.ok(!writtenPaths(rig).includes(where), `an intent names ${where}`);
      assert.equal(rig.read(where), null);
      // The content is written at the entry's own path, which rule 5 accepted: nothing is lost.
      assert.equal(rig.read(held ? B_MD : path("notes/g.md")), C2);
    }
  });

  test(`S1: by the path rules alone, a folder move never moves a held file to ${where}`, () => {
    const rig = plainRig(where);
    rig.input({ kind: "response", response: page(rig.counter(), [folderMoveTo(where)]) });
    assert.ok(!writtenPaths(rig).includes(where), `an intent names ${where}`);
    assert.equal(rig.read(where), null);
    assert.equal(rig.read(A_MD), C1, "the note stays where it is");
    assert.deepEqual(
      rig.snapshot().exclusions.map((e) => [e.fileId, e.path, e.kind]),
      [[F1, where, where === OUTSIDE ? "quarantine" : "excluded"]],
    );
  });

  test(`S1: a fetch of the current revision writes and moves nothing to ${where}`, () => {
    const rig = plainRig(where, true);
    rig.answerPulls();
    rig.run();
    assert.ok(!writtenPaths(rig).includes(where), `an intent names ${where}`);
    assert.equal(rig.read(where), null);
    assert.equal(rig.read(A_MD), C1, "the local file stays");
  });

  test(`R11, S1: a pulled create or move to ${where} writes nothing there and records the stand-in`, () => {
    const rig = plainRig(where);
    rig.input({
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, file: G1, path: where, content: C2, kind: "create" }),
        entry({ seq: 102, file: F1, path: where, content: C1, kind: "move", changes: ["path"] }),
      ]),
    });
    assert.deepEqual(writtenPaths(rig), []);
    assert.equal(rig.read(where), null);
    assert.equal(rig.read(A_MD), C1);
    const kind = where === OUTSIDE ? "quarantine" : "excluded";
    assert.ok(rig.snapshot().exclusions.some((e) => e.fileId === G1 && e.kind === kind));
    assert.deepEqual(rig.queue(), [], "nothing is sent");
  });
}

test("near miss: an honest current path is still followed", () => {
  const rig = plainRig(path("notes/moved.md"));
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, file: G1, path: path("notes/g.md"), content: C2, kind: "create" }),
    ]),
  });
  assert.equal(rig.read(path("notes/moved.md")), C2);
});
