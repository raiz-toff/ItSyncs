/**
 * Security review, finding S1 (the last line of defence): the vault adapter refuses an intent whose
 * path is hidden (`.obsidian/...`, where Obsidian loads plugins from), stays on the device, or
 * leaves the vault, whatever the core says. Here over the fake vault: every kind of intent, every
 * form of a bad path, and what the person is told. `security-adapter-disk.test.ts` shows the same
 * on a real disk.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type PathPolicy,
  sha256ContentHash,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { VaultPaths } from "@obsidockd/sync-rules";
import { DEFAULT_ASSUMPTIONS } from "#src/assumptions.js";
import { platformCapabilities } from "#src/capabilities.js";
import type { VaultNotices } from "#src/ports.js";
import {
  FakeClock,
  FakeVaultIo,
  NfcPathPolicy,
  RecordingLog,
  RecordingNotices,
} from "#src/testing/index.js";
import { VaultAdapter, type VaultAdapterOptions } from "#src/vault/adapter.js";
import { type UnsafePath, unsafePath } from "#src/vault/path-guard.js";
import {
  BAD_PATHS,
  EVIL,
  EVIL_HASH,
  GOOD_PATHS,
  groupMove,
  hashOf,
  moveTo,
  removeAt,
  step,
  WINDOWS_ONLY_PATHS,
  writeAt as write,
  writeTo,
} from "./s1-support.js";
import { idle } from "./support.js";

const BYTES = new TextEncoder().encode(
  "module.exports = class extends require('obsidian').Plugin {}",
);

function adapterOver(io: FakeVaultIo, staged: Map<ContentHash, Uint8Array>): VaultAdapter {
  const adapter = new VaultAdapter({
    io,
    paths: new NfcPathPolicy(),
    clock: io.clock,
    log: new RecordingLog(),
    notices: new RecordingNotices(),
    assumptions: DEFAULT_ASSUMPTIONS,
    hasher: { hash: async (bytes) => sha256ContentHash(bytes) },
  });
  adapter.beginStart((hash) => staged.get(hash) ?? null);
  return adapter;
}

function writeAt(path: string, hash: ContentHash): VaultIntent {
  return {
    intentId: 1,
    action: "write",
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: 0,
    fileId: null,
    path,
    toPath: null,
    contentHash: hash,
    expectedSource: "absent",
    expectedTarget: "absent",
  } as unknown as VaultIntent;
}

test("S1 security: the adapter writes nothing into a hidden folder such as .obsidian/plugins", async () => {
  const io = new FakeVaultIo(new FakeClock(idle));
  const staged = new Map<ContentHash, Uint8Array>();
  const hash = sha256ContentHash(BYTES);
  staged.set(hash, BYTES);
  const adapter = adapterOver(io, staged);
  const target = ".obsidian/plugins/evil/main.js";
  const result = await adapter.applyIntent(writeAt(target, hash));
  const written = io.hiddenFiles().some((file) => file.path === target);
  assert.equal(written, false, `the adapter wrote ${target} (result: ${result.kind})`);
  assert.notEqual(result.kind, "applied");
});

// Every kind of intent, every form of a bad path.

const HELD = "a note the device holds";
const SECRET = '{"token":"secret"}';

interface World {
  readonly io: FakeVaultIo;
  readonly adapter: VaultAdapter;
  readonly notices: RecordingNotices;
  readonly log: RecordingLog;
  readonly refused: { path: string; why: UnsafePath }[];
}

function world(options: Partial<VaultAdapterOptions> = {}, tellsRefusals = false): World {
  const io = new FakeVaultIo(new FakeClock(idle));
  io.seed("notes/held.md", HELD);
  io.seed("notes/other.md", "another note");
  io.seed(".obsidian/app.json", SECRET);
  const notices = new RecordingNotices();
  const log = new RecordingLog();
  const refused: { path: string; why: UnsafePath }[] = [];
  const told: VaultNotices = tellsRefusals
    ? {
        withheld: (path, reason) => notices.withheld(path, reason),
        recovered: (path) => notices.recovered(path),
        refused: (path, why) => refused.push({ path, why }),
      }
    : notices;
  const adapter = new VaultAdapter({
    io,
    paths: new NfcPathPolicy(),
    clock: io.clock,
    log,
    notices: told,
    assumptions: DEFAULT_ASSUMPTIONS,
    hasher: { hash: async (bytes) => sha256ContentHash(bytes) },
    ...options,
  });
  const staged = new Map<ContentHash, Uint8Array>([[EVIL_HASH, EVIL]]);
  adapter.beginStart((hash) => staged.get(hash) ?? null);
  return { io, adapter, notices, log, refused };
}

/** Everything on the fake disk: visible files, hidden files, folders and the bin. */
function diskOf(io: FakeVaultIo): string {
  const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
  return JSON.stringify({
    files: io.getFiles().map((file) => file.path),
    hidden: io.hiddenFiles().map((file) => `${file.path}=${text(file.bytes)}`),
    folders: [...io.getFolders()].sort(),
    trashed: io.trashed.map((file) => file.path),
  });
}

/** The intents that name `bad` in each place an intent can name a path. */
function intentsNaming(bad: unknown): readonly (readonly [string, VaultIntent])[] {
  const held = hashOf(HELD);
  const secret = hashOf(SECRET);
  return [
    ["a write of a new file", write(bad)],
    ["a write over a held file", writeTo(bad, null, secret)],
    ["a write that lands at a new path", writeTo("notes/held.md", bad, held)],
    ["a write whose source is the path", writeTo(bad, "notes/new.md", secret)],
    ["a move to the path", moveTo("notes/held.md", bad, held)],
    ["a move from the path", moveTo(bad, "notes/taken.md", secret)],
    ["a remove", removeAt(bad, secret)],
    ["a remove of a held item", removeAt(bad, secret, "remove-held")],
    ["a step of a folder move to the path", groupMove([step("notes/held.md", bad, held)])],
    ["a step of a folder move from the path", groupMove([step(bad, "notes/taken.md", secret)])],
    [
      "a step through a temporary path to the path",
      groupMove([step("notes/held.md", bad, held, ".sync-tmp/7-0")]),
    ],
    [
      "a step back from a temporary path to the path",
      groupMove([step("notes/held.md", bad, held, ".sync-tmp/7-0", "at-temporary")]),
    ],
    [
      "a later step of a folder move",
      groupMove([step("notes/held.md", "moved/held.md", held), step("notes/other.md", bad, held)]),
    ],
    [
      "a step already done",
      groupMove(
        [
          step("notes/other.md", bad, held, null, "done"),
          step("notes/held.md", "moved/h.md", held),
        ],
        1,
      ),
    ],
  ];
}

async function assertRefused(w: World, name: string, intent: VaultIntent): Promise<void> {
  const before = diskOf(w.io);
  const result = await w.adapter.applyIntent(intent);
  assert.deepEqual(result, { kind: "failed", cause: "io" }, name);
  assert.equal(diskOf(w.io), before, `${name}: the disk changed`);
}

test("S1 security: no kind of intent changes anything when one of its paths is a bad one", async () => {
  for (const bad of [...BAD_PATHS, undefined, 7, {}, ["notes/a.md"]]) {
    for (const [kind, intent] of intentsNaming(bad)) {
      const w = world();
      await assertRefused(w, `${kind}, ${JSON.stringify(bad)}`, intent);
      assert.equal(w.notices.recoveredFiles.length, 0);
      assert.ok(w.log.lines.some((line) => line.code === "path-refused"));
    }
  }
});

test("S1 security: a folder move names no temporary path but the host's own", async () => {
  const held = hashOf(HELD);
  const temporaries = [
    ".sync-tmp/../notes/evil.md",
    ".sync-tmp/../.obsidian/plugins/evil/main.js",
    ".sync-tmp/bin/notes/held.md",
    ".sync-tmp/new-1",
    ".sync-tmp/aside-1-0",
    ".sync-tmp/7-0.json",
    ".sync-tmp/7-0/x",
    ".sync-tmp/",
    ".sync-tmpx/7-0",
    ".obsidian/7-0",
    "notes/7-0",
    "../7-0",
    "",
    7,
  ];
  for (const temporary of temporaries) {
    for (const state of ["pending", "at-temporary", "discard", "done"] as const) {
      const w = world();
      const intent = groupMove([step("notes/held.md", "moved/held.md", held, temporary, state)]);
      await assertRefused(w, `${String(temporary)} ${state}`, intent);
    }
  }
});

test("S1 security: an intent of no known kind changes nothing", async () => {
  const w = world();
  const unknown = { ...write("notes/new.md"), action: "write-anywhere" } as unknown as VaultIntent;
  await assertRefused(w, "unknown", unknown);
});

test("S1 security: the settings folder is refused under the name this vault gives it, in any letters", async () => {
  for (const bad of ["config/plugins/evil/main.js", "Config/app.json", "CONFIG/x/y.md", "config"]) {
    for (const [kind, intent] of intentsNaming(bad)) {
      const w = world({ settingsFolder: "config" });
      w.io.seed("config/app.json", SECRET);
      await assertRefused(w, `${kind}, ${bad}`, intent);
    }
  }
  // The vault's own rules know the folder too, when the host is not told its name.
  const paths = new VaultPaths((path) => path === "config" || path.startsWith("config/"));
  const w = world({ paths });
  await assertRefused(w, "by the rules", write("config/plugins/evil/main.js"));
  // Another folder of that name deeper in the vault is an ordinary folder.
  const deep = world({ settingsFolder: "config" });
  assert.equal((await deep.adapter.applyIntent(write("notes/config/a.md"))).kind, "applied");
});

test("S1 security: a path this device cannot hold is refused where a file would land", async () => {
  const paths = new NfcPathPolicy();
  const windows = platformCapabilities({ platform: "windows", paths, fileLimit: null });
  const canHold = (path: VaultPath): boolean => windows.canRepresent(path);
  const held = hashOf(HELD);
  for (const bad of WINDOWS_ONLY_PATHS) {
    const landing: (readonly [string, VaultIntent])[] = [
      ["write", write(bad)],
      ["write to", writeTo("notes/held.md", bad, held)],
      ["move", moveTo("notes/held.md", bad, held)],
      ["step", groupMove([step("notes/held.md", bad, held)])],
      ["step through temporary", groupMove([step("notes/held.md", bad, held, ".sync-tmp/7-0")])],
    ];
    for (const [kind, intent] of landing) {
      const w = world({ canHold }, true);
      await assertRefused(w, `${kind}, ${bad}`, intent);
      assert.deepEqual(w.refused, [{ path: bad, why: "not-here" }]);
    }
  }
});

test("S1 security: the person is told once which path was refused, and why", async () => {
  const told = world({}, true);
  const bad = ".obsidian/plugins/evil/main.js";
  await told.adapter.applyIntent(write(bad));
  await told.adapter.applyIntent(write(bad));
  assert.deepEqual(told.refused, [{ path: bad, why: "stays-local" }]);
  await told.adapter.applyIntent(moveTo("notes/held.md", "../outside.md", hashOf(HELD)));
  assert.deepEqual(told.refused[1], { path: "../outside.md", why: "path-rules" });
  assert.equal(told.notices.withheldFiles.length, 0);
  // A plugin that does not know the new notice still shows the path, as a file it cannot use.
  const old = world();
  await old.adapter.applyIntent(write(bad));
  await old.adapter.applyIntent(write(bad));
  assert.deepEqual(old.notices.withheldFiles, [{ path: bad, reason: "unreadable" }]);
  assert.equal(old.log.lines.filter((line) => line.code === "path-refused").length, 2);
});

/** In the vault and visible, so the core may look at them. They only never sync. */
const SYSTEM_FILES = BAD_PATHS.filter((path) => /thumbs|desktop|~\$|recycle/i.test(path));

test("S1 security: nothing hidden or outside the vault is read or hashed for the core", async () => {
  const w = world();
  assert.equal(SYSTEM_FILES.length, 5);
  for (const bad of BAD_PATHS.filter((path) => !SYSTEM_FILES.includes(path))) {
    const path = bad as VaultPath;
    assert.equal(await w.adapter.read(path), null, `read ${JSON.stringify(bad)}`);
    assert.equal(await w.adapter.hash(path), null, `hash ${JSON.stringify(bad)}`);
    assert.equal(await w.adapter.hashNow(path), null, `hashNow ${JSON.stringify(bad)}`);
  }
  const held = await w.adapter.read("notes/held.md" as VaultPath);
  assert.deepEqual(held, new TextEncoder().encode(HELD));
});

function unsafeWhy(path: string, paths: PathPolicy = new NfcPathPolicy()): UnsafePath | null {
  return unsafePath(path, { paths });
}

test("S1 security: the check alone, for every bad form and every ordinary one", () => {
  for (const paths of [new NfcPathPolicy(), new VaultPaths()]) {
    for (const bad of BAD_PATHS) {
      assert.notEqual(unsafeWhy(bad, paths), null, `${JSON.stringify(bad)} is taken`);
    }
    for (const good of [...GOOD_PATHS, ...WINDOWS_ONLY_PATHS]) {
      assert.equal(unsafeWhy(good, paths), null, `${good} is refused`);
    }
  }
  assert.equal(unsafePath(null, { paths: new NfcPathPolicy() }), "not-a-path");
  assert.equal(unsafeWhy("../outside.md"), "path-rules");
  assert.equal(unsafeWhy(".git/hooks/pre-commit"), "stays-local");
  assert.equal(unsafeWhy("Thumbs.db"), "stays-local");
  // A name a disk may take for a hidden one: the letters the key drops stand before the dot.
  assert.notEqual(unsafeWhy("\u200b.obsidian/app.json", new VaultPaths()), null);
});

test("S1 security: ordinary paths still work, for every kind of intent", async () => {
  for (const good of GOOD_PATHS) {
    const w = world({}, true);
    const made = hashOf(HELD);
    assert.equal((await w.adapter.applyIntent(write(good))).kind, "applied", `write ${good}`);
    const moved = `moved/${good}`;
    assert.equal(
      (await w.adapter.applyIntent(moveTo(good, moved, EVIL_HASH))).kind,
      "applied",
      `move ${good}`,
    );
    const direct = groupMove([step(moved, good, EVIL_HASH)]);
    assert.equal((await w.adapter.applyIntent(direct)).kind, "applied", `step ${good}`);
    const out = groupMove([step(good, moved, EVIL_HASH, ".sync-tmp/7-0")]);
    assert.equal((await w.adapter.applyIntent(out)).kind, "applied", `out ${good}`);
    const back = groupMove([step(good, moved, EVIL_HASH, ".sync-tmp/7-0", "at-temporary")]);
    assert.equal((await w.adapter.applyIntent(back)).kind, "applied", `back ${good}`);
    assert.equal(
      (await w.adapter.applyIntent(writeTo("notes/held.md", good, made))).kind,
      "applied",
      `write to ${good}`,
    );
    assert.equal(
      (await w.adapter.applyIntent(removeAt(good, EVIL_HASH))).kind,
      "applied",
      `remove ${good}`,
    );
    assert.deepEqual(w.refused, []);
    assert.deepEqual(
      w.io
        .getFiles()
        .map((file) => file.path)
        .sort(),
      [moved, "notes/other.md"].sort(),
    );
    assert.deepEqual(
      w.io.hiddenFiles().map((file) => file.path),
      [".obsidian/app.json"],
    );
  }
});

test("S1 security: a start puts nothing from the hidden folder at a bad path, and loses none of it", async () => {
  const kept = "content a kill left in the hidden folder";
  const expected = hashOf(kept);
  for (const bad of [".obsidian/plugins/evil/main.js", ".git/hooks/pre-commit", "../outside.md"]) {
    const notes = [
      { kind: "replace", from: bad, expected, newHash: EVIL_HASH },
      { kind: "move", from: bad, expected, to: "notes/landed.md" },
      { kind: "move", from: "notes/left.md", expected, to: bad },
      { kind: "group", from: bad, expected },
    ];
    for (const note of notes) {
      const w = world();
      const file = note.kind === "group" ? ".sync-tmp/7-0" : ".sync-tmp/aside-1-0";
      w.io.seed(file, kept);
      w.io.seed(`${file}.json`, JSON.stringify(note));
      const hiddenBefore = w.io.hiddenFiles().filter((each) => !each.path.startsWith(".sync-tmp/"));
      await w.adapter.recover(null);
      const hiddenNow = w.io.hiddenFiles().filter((each) => !each.path.startsWith(".sync-tmp/"));
      assert.deepEqual(hiddenNow, hiddenBefore, `${note.kind} ${bad}: a hidden file changed`);
      const visible = w.io.getFiles().map((each) => each.path);
      assert.ok(!visible.some((each) => each.includes("..")), visible.join(", "));
      // The content is kept at a visible path, and the person is told where.
      assert.equal(w.notices.recoveredFiles.length, 1, `${note.kind} ${bad}`);
      assert.equal(w.io.text(w.notices.recoveredFiles[0] as string), kept);
    }
  }
  // A file a kill left on its way to the bin, below a hidden name: the same.
  const w = world();
  w.io.seed(".sync-tmp/bin/.obsidian/plugins/evil/main.js", kept);
  await w.adapter.recover(null);
  assert.deepEqual(
    w.io.hiddenFiles().map((each) => each.path),
    [".obsidian/app.json"],
  );
  assert.equal(w.io.text(w.notices.recoveredFiles[0] as string), kept);
});
