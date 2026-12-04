/** Folder-move delivery (T105: FR-054). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, PresentedEntry, VaultPath } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import type { DeviceEffect } from "#src/effects.js";
import { planGroup } from "#src/pull/group-steps.js";
import { binding, C1, fileId, hashOf, page, path, pos, Rig, rev, seq, text } from "./harness.js";

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;

const FILES: readonly (readonly [FileId, VaultPath, VaultPath])[] = [
  [fileId("F1"), path("notes/a.md"), path("archive/a.md")],
  [fileId("F2"), path("notes/b.md"), path("archive/b.md")],
  [fileId("F3"), path("notes/c.md"), path("archive/c.md")],
];

function folderEntry(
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

function threeFiles(): Rig {
  const rig = new Rig();
  rig.seed(FILES.map(([file, from]) => binding({ fileId: file, path: from })));
  for (const [, from] of FILES) rig.vault.seedFile(from, text(C1));
  rig.boot();
  return rig;
}

test("FR-054: members arrive across continuation pages; the cursor moves only after the last", () => {
  const rig = threeFiles();
  const first = folderEntry(FILES.slice(0, 2));
  rig.input({
    kind: "response",
    response: page(rig.counter(), [first], {
      end: pos(100),
      head: pos(101),
      more: true,
      continuation: { seq: seq(101), memberOffset: 2 },
    }),
  });
  assert.ok(
    !rig.emitted.some((e) => e.kind === "vault-apply"),
    "nothing is applied before every member arrived",
  );
  assert.equal(rig.snapshot().state.cursor?.seq, 100n);
  const continuation = rig.lastSent();
  assert.ok(continuation.kind === "pull");
  assert.equal(continuation.memberOffset, 2);
  assert.equal(continuation.cursor?.seq, 100n, "no cursor inside the entry");
  rig.input({
    kind: "response",
    response: page(rig.counter(), [folderEntry(FILES.slice(2))], { end: pos(101) }),
  });
  for (const [file, from, to] of FILES) {
    assert.equal(rig.read(from), null);
    assert.equal(rig.read(to), C1);
    assert.equal(rig.bindingOf(file)?.path, to);
    assert.deepEqual(rig.bindingOf(file)?.base, rev(`M${file}`));
  }
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
});

test("FR-054: one group intent holds every member, applied one durable step at a time", () => {
  const rig = threeFiles();
  rig.input(
    { kind: "response", response: page(rig.counter(), [folderEntry(FILES)]) },
    isKind("vault-apply"),
  );
  const [intent] = rig.snapshot().intents;
  assert.equal(intent?.action, "group-move");
  assert.equal(intent?.steps?.length, 3);
  assert.equal(intent?.started, true);
  rig.run();
  const steps = rig.emitted
    .filter(isKind("device-commit"))
    .map((c) => (c.kind === "device-commit" ? c.transaction.putIntents?.[0]?.nextStep : undefined))
    .filter((n) => n !== undefined);
  assert.deepEqual(steps, [0, 0, 1, 2], "nextStep advances durably after each step");
  assert.deepEqual(rig.snapshot().intents, []);
});

test("crash and replay: a crash between steps resumes the group from its recorded step", () => {
  const rig = threeFiles();
  let applies = 0;
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry(FILES)]) }, (effect) => {
    if (effect.kind === "vault-apply") applies++;
    return applies === 2 && effect.kind === "vault-apply";
  });
  rig.crash();
  rig.boot();
  rig.deliverEvents();
  if (rig.state.awaiting?.kind === "pull") {
    rig.input({ kind: "response", response: page(rig.counter(), [folderEntry(FILES)]) });
  }
  for (const [file, from, to] of FILES) {
    assert.equal(rig.read(from), null);
    assert.equal(rig.read(to), C1);
    assert.equal(rig.bindingOf(file)?.path, to);
  }
  assert.deepEqual(rig.queue(), [], "no echo of the group's own moves is recorded");
});

test("FR-054: each target is vacated before a member moves onto it", () => {
  const member = (file: string, from: string, to: string, index: number) => ({
    fileId: fileId(file),
    fromPath: path(from),
    toPath: path(to),
    expectedSource: hashOf(C1),
    expectedTarget: "absent" as const,
    unacked: false,
    seq: seq(7),
    index,
  });
  const chain = planGroup(
    [member("A", "a", "b", 0), member("B", "b", "c", 1)],
    new ScriptedPathPolicy(),
  );
  assert.deepEqual(
    chain.steps.map((s) => s.fileId),
    ["B", "A"],
  );
  assert.deepEqual(chain.deferred, []);
});

test("FR-144, FR-119: an absent member is not moved and becomes a missing item; the others complete", () => {
  const rig = new Rig();
  rig.seed(FILES.map(([file, from]) => binding({ fileId: file, path: from })));
  for (const [, from] of FILES.slice(1)) rig.vault.seedFile(from, text(C1));
  rig.vault.seedFile(FILES[0]?.[1] as VaultPath, text(C1));
  rig.boot();
  rig.vault.evict(FILES[0]?.[1] as VaultPath);
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry(FILES)]) });
  assert.deepEqual(
    rig.snapshot().missing.map((m) => m.fileId),
    ["F1"],
  );
  assert.deepEqual(rig.queue(), [], "no delete is inferred");
  assert.equal(rig.read(path("archive/b.md")), C1);
  assert.equal(rig.read(path("archive/c.md")), C1);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
});
