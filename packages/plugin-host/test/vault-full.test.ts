/** One change of the vault that finds no room, at each of its writes: what it throws and leaves. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256ContentHash, utf8Encode, type VaultIntent } from "@obsidockd/protocol";
import { DEFAULT_ASSUMPTIONS, type ObsidianAssumptions } from "#src/assumptions.js";
import { VaultFullError } from "#src/disk-full.js";
import {
  FakeClock,
  type FakeVaultBehaviour,
  FakeVaultIo,
  NfcPathPolicy,
  RecordingLog,
  RecordingNotices,
} from "#src/testing/index.js";
import { VaultAdapter } from "#src/vault/adapter.js";
import { idle } from "./support.js";

const OLD = "the old content";
/** Larger than the note of a move aside, so a note that fits says nothing about it. */
const LARGE = "x".repeat(2_000);
const NEW = "the new content, which is longer";
const hash = (text: string) => sha256ContentHash(utf8Encode(text));

function rig(
  assumptions: Partial<ObsidianAssumptions> = {},
  behaviour: Partial<FakeVaultBehaviour> = {},
) {
  const clock = new FakeClock(idle);
  const io = new FakeVaultIo(clock, behaviour);
  const notices = new RecordingNotices();
  const adapter = new VaultAdapter({
    io,
    paths: new NfcPathPolicy(),
    clock,
    log: new RecordingLog(),
    notices,
    // A note is changed as a binary file, so it is moved aside.
    assumptions: { ...DEFAULT_ASSUMPTIONS, syncHashLimit: 0, ...assumptions },
    hasher: { hash: async (bytes) => sha256ContentHash(bytes) },
  });
  io.seed("p.bin", OLD);
  adapter.beginStart((wanted) => (wanted === hash(NEW) ? utf8Encode(NEW) : null));
  /** The disk is full from the first write to a path that `when` takes. */
  const fullAt = (when: (path: string) => boolean, left = 0): void => {
    io.beforeWrite = (path) => {
      if (when(path)) io.free = left;
    };
  };
  const space = (): void => {
    io.beforeWrite = () => {};
    io.free = Number.POSITIVE_INFINITY;
  };
  const full = (intent: VaultIntent) =>
    assert.rejects(
      async () => adapter.applyIntent(intent),
      (error) => error instanceof VaultFullError,
    );
  return { io, adapter, notices, fullAt, space, full };
}

const intent = (change: object): VaultIntent =>
  ({
    intentId: 7,
    action: "write",
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: 0,
    path: "p.bin",
    toPath: null,
    contentHash: hash(NEW),
    expectedSource: hash(OLD),
    expectedTarget: "absent",
    ...change,
  }) as unknown as VaultIntent;

const WRITE = intent({});
const MOVE = intent({ action: "move", toPath: "q.bin", contentHash: null });
const CREATE = intent({ path: "new.bin", expectedSource: "absent" });

test("a replace whose room went after the check takes the cut file back and the old one stays", async () => {
  for (const left of [0, 3]) {
    const { io, adapter, fullAt, space, full } = rig();
    fullAt((path) => path === "p.bin" && io.free === Number.POSITIVE_INFINITY, left);
    // Once the cut file is gone there is room for the old one again.
    io.beforeCall = (call) => {
      if (call.op === "remove" && call.path === "p.bin") io.free = OLD.length;
    };
    await full(WRITE);
    assert.equal(io.text("p.bin"), OLD);
    assert.deepEqual(io.hiddenFiles(), []);
    space();
    assert.deepEqual(await adapter.applyIntent(WRITE), { kind: "applied" });
    assert.equal(io.text("p.bin"), NEW);
  }
});

test("an old file that no longer fits waits hidden, and the next start with room puts it back", async () => {
  for (const change of [WRITE, MOVE]) {
    const { io, adapter, notices, fullAt, space, full } = rig();
    fullAt((path) => !path.startsWith(".sync-tmp/"));
    await full(change);
    assert.deepEqual(io.snapshot(), {}, "nothing cut short is visible");
    const calls = io.calls.length;
    await assert.rejects(
      () => adapter.recover({ intents: [change] }),
      (error) => error instanceof VaultFullError,
    );
    assert.ok(io.calls.length - calls < 10, "no name after the other is tried");
    space();
    await adapter.recover({ intents: [change] });
    assert.deepEqual(io.snapshot(), { "p.bin": OLD });
    assert.deepEqual(io.hiddenFiles(), []);
    assert.deepEqual(notices.recoveredFiles, []);
  }
});

test("a cut file that cannot be removed is never taken for the user's, and the old one is kept", async () => {
  for (const change of [WRITE, CREATE]) {
    const { io, fullAt, full } = rig();
    fullAt((path) => !path.startsWith(".sync-tmp/"), 3);
    const { remove } = io.adapter;
    io.adapter.remove = async (path) => {
      if (!path.startsWith(".sync-tmp/")) throw new Error("cannot be removed");
      await remove(path);
    };
    await full(change);
    assert.equal(io.text(change.path), NEW.slice(0, 3));
    const kept = [...Object.values(io.snapshot())];
    for (const file of io.hiddenFiles()) kept.push(new TextDecoder().decode(file.bytes));
    assert.ok(kept.includes(OLD));
  }
});

test("a move whose copy does not fit at its target puts the file back", async () => {
  for (const leaves of ["what-fits", "nothing"] as const) {
    const { io, fullAt, full } = rig({}, { fullLeaves: leaves });
    fullAt((path) => path === "q.bin", OLD.length - 1);
    io.beforeCall = (call) => {
      if (call.op === "create" && call.path === "p.bin") io.free = OLD.length;
    };
    await full(MOVE);
    assert.deepEqual(io.snapshot(), { "p.bin": OLD });
    assert.deepEqual(io.hiddenFiles(), []);
  }
});

test("a new file that does not fit leaves nothing, and the folder made for it is harmless", async () => {
  for (const rename of [false, true]) {
    for (const left of [0, 5]) {
      const { io, adapter, space, full } = rig({ renameRefusesExistingTarget: rename });
      io.free = left;
      await full(CREATE);
      assert.deepEqual(io.snapshot(), { "p.bin": OLD });
      assert.deepEqual(io.hiddenFiles(), []);
      space();
      assert.deepEqual(await adapter.applyIntent(CREATE), { kind: "applied" });
    }
  }
});

test("a note of a move aside that does not fit leaves no part of it", async () => {
  const { io, fullAt, full } = rig();
  fullAt((path) => path.endsWith(".json"), 4);
  await full(WRITE);
  assert.deepEqual(io.snapshot(), { "p.bin": OLD });
  assert.deepEqual(io.hiddenFiles(), []);
});

test("a folder move takes no file out of the vault while there is no room to put it back", async () => {
  const step = {
    fileId: "f",
    fromPath: "p.bin",
    toPath: "q.bin",
    temporaryPath: ".sync-tmp/7-0",
    memberIndex: 0,
    expectedSource: hash(LARGE),
    expectedTarget: "absent",
  };
  const out = intent({ action: "group-move", steps: [{ ...step, state: "pending" }] });
  const back = intent({ action: "group-move", steps: [{ ...step, state: "at-temporary" }] });
  const { io, adapter, space, full } = rig();
  io.seed("p.bin", LARGE);
  io.free = 1_000;
  await full(out);
  assert.deepEqual(io.snapshot(), { "p.bin": LARGE });
  assert.deepEqual(io.hiddenFiles(), []);
  space();
  assert.deepEqual(await adapter.applyIntent(out), { kind: "applied" });
  io.free = 2;
  await full(back);
  assert.deepEqual(io.snapshot(), {}, "nothing cut short at the target");
  space();
  await adapter.recover({ intents: [back] });
  assert.deepEqual(await adapter.applyIntent(back), { kind: "applied" });
  assert.deepEqual(io.snapshot(), { "q.bin": LARGE });
  assert.deepEqual(io.hiddenFiles(), []);
});

test("a full disk refuses the removal or rename the platform refuses, and changes nothing", async () => {
  const enospc = async (): Promise<never> => {
    throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
  };
  const removal = rig();
  removal.io.trash = enospc;
  // The file is moved out and checked before it goes to the bin, which refuses it, so it goes back.
  (removal.io.adapter as { trash: unknown }).trash = enospc;
  await removal.full(intent({ action: "remove", contentHash: null }));
  assert.equal(removal.io.text("p.bin"), OLD);
  const renaming = rig({ renameRefusesExistingTarget: true });
  renaming.io.rename = enospc;
  await renaming.full(MOVE);
  assert.deepEqual(renaming.io.snapshot(), { "p.bin": OLD });
});

test("an error that is no full disk is still a failed change, tried again by the core", async () => {
  const { io, adapter } = rig();
  io.createBinary = async () => {
    throw Object.assign(new Error("EACCES: no space left on device"), { code: "EACCES" });
  };
  assert.deepEqual(await adapter.applyIntent(CREATE), { kind: "failed", cause: "io" });
});
