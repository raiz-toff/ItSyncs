/**
 * Security review, finding S1, on a real disk: a folder in the temporary folder holds a vault and,
 * beside it, a place outside. The adapter runs over `DiskVaultIo`, which hands every path to the
 * disk unchecked, as Obsidian's desktop adapter does. So what a fake vault cannot show is shown
 * here: `..` does not leave the vault, a short name of Windows does not reach a hidden folder, and a
 * link that points out of the vault is not followed.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import {
  type ContentHash,
  sha256ContentHash,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { VaultPaths } from "@obsidockd/sync-rules";
import { DEFAULT_ASSUMPTIONS } from "#src/assumptions.js";
import { platformCapabilities } from "#src/capabilities.js";
import { FakeClock, RecordingLog } from "#src/testing/index.js";
import { VaultAdapter, type VaultAdapterOptions } from "#src/vault/adapter.js";
import type { UnsafePath } from "#src/vault/path-guard.js";
import { DiskVaultIo, type DiskVaultOptions, treeOf } from "./disk-vault-io.js";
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
  writeAt,
  writeTo,
} from "./s1-support.js";
import { idle } from "./support.js";

const HELD = "a note the device holds";
const SECRET = '{"token":"secret"}';
const WINDOWS = process.platform === "win32";

interface World {
  /** The folder that holds the vault and what is outside it. */
  readonly top: string;
  readonly vault: string;
  readonly outside: string;
  readonly io: DiskVaultIo;
  readonly adapter: VaultAdapter;
  readonly refused: { path: string; why: UnsafePath }[];
}

interface WorldOptions extends DiskVaultOptions {
  readonly adapter?: Partial<VaultAdapterOptions>;
  /** Makes links and folders before the adapter first looks at the vault. */
  readonly prepare?: (vault: string, outside: string) => void;
  /** Another disk than the plain one. */
  readonly io?: (vault: string, options: DiskVaultOptions) => DiskVaultIo;
}

function world(t: TestContext, options: WorldOptions = {}): World {
  const top = mkdtempSync(path.join(tmpdir(), "itsyncs-s1-"));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const vault = path.join(top, "deep", "vault");
  const outside = path.join(top, "deep", "outside");
  mkdirSync(path.join(vault, "notes"), { recursive: true });
  mkdirSync(path.join(vault, ".obsidian", "plugins"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(vault, "notes", "held.md"), HELD);
  writeFileSync(path.join(vault, "notes", "other.md"), "another note");
  writeFileSync(path.join(vault, ".obsidian", "app.json"), SECRET);
  writeFileSync(path.join(outside, "secret.md"), SECRET);
  options.prepare?.(vault, outside);
  const io = options.io?.(vault, options) ?? new DiskVaultIo(vault, options);
  const refused: { path: string; why: UnsafePath }[] = [];
  const adapter = new VaultAdapter({
    io,
    paths: new VaultPaths(),
    clock: new FakeClock(idle),
    log: new RecordingLog(),
    notices: {
      withheld: () => {},
      recovered: () => {},
      refused: (file, why) => refused.push({ path: file, why }),
    },
    assumptions: DEFAULT_ASSUMPTIONS,
    hasher: { hash: async (bytes) => sha256ContentHash(bytes) },
    ...options.adapter,
  });
  const staged = new Map<ContentHash, Uint8Array>([[EVIL_HASH, EVIL]]);
  adapter.beginStart((hash) => staged.get(hash) ?? null);
  return { top, vault, outside, io, adapter, refused };
}

/** The intents that name `bad` in each place an intent can name a path. */
function intentsNaming(bad: string): readonly (readonly [string, VaultIntent])[] {
  const held = hashOf(HELD);
  const secret = hashOf(SECRET);
  return [
    ["write", writeAt(bad)],
    ["write over", writeTo(bad, null, secret)],
    ["write to", writeTo("notes/held.md", bad, held)],
    ["write from", writeTo(bad, "notes/new.md", secret)],
    ["move to", moveTo("notes/held.md", bad, held)],
    ["move from", moveTo(bad, "notes/taken.md", secret)],
    ["remove", removeAt(bad, secret)],
    ["remove held", removeAt(bad, secret, "remove-held")],
    ["step to", groupMove([step("notes/held.md", bad, held)])],
    ["step from", groupMove([step(bad, "notes/taken.md", secret)])],
    ["step out", groupMove([step("notes/held.md", bad, held, ".sync-tmp/7-0")])],
    ["step back", groupMove([step("notes/held.md", bad, held, ".sync-tmp/7-0", "at-temporary")])],
    [
      "later step",
      groupMove([step("notes/held.md", "moved/held.md", held), step("notes/other.md", bad, held)]),
    ],
  ];
}

/** Applies the intent and checks that nothing in or beside the vault changed. */
async function assertRefused(w: World, name: string, intent: VaultIntent): Promise<void> {
  const before = treeOf(w.top);
  const result = await w.adapter.applyIntent(intent);
  assert.deepEqual(result, { kind: "failed", cause: "io" }, name);
  assert.deepEqual(treeOf(w.top), before, `${name}: the disk changed`);
}

test("S1 security, real disk: no intent with a bad path changes a file in or beside the vault", async (t) => {
  const w = world(t);
  for (const bad of BAD_PATHS) {
    for (const [kind, intent] of intentsNaming(bad)) {
      await assertRefused(w, `${kind}, ${JSON.stringify(bad)}`, intent);
    }
  }
  // Not even the host's own hidden folder was made.
  assert.equal(existsSync(path.join(w.vault, ".sync-tmp")), false);
  assert.equal(w.refused.length, BAD_PATHS.length);
});

test("S1 security, real disk: `..` would leave the vault on this disk, and the adapter does not let it", async (t) => {
  const w = world(t);
  // The disk itself takes the path out of the vault: this is what the adapter stands before.
  assert.equal(w.io.full("../outside/secret.md"), path.join(w.outside, "secret.md"));
  assert.equal(readFileSync(w.io.full("../outside/secret.md"), "utf8"), SECRET);
  const secret = hashOf(SECRET);
  for (const bad of ["../outside/secret.md", "notes/../../outside/secret.md"]) {
    assert.equal(await w.adapter.read(bad as VaultPath), null);
    assert.equal(await w.adapter.hash(bad as VaultPath), null);
    assert.equal(await w.adapter.hashNow(bad as VaultPath), null);
    await assertRefused(w, `remove ${bad}`, removeAt(bad, secret));
    await assertRefused(w, `move in ${bad}`, moveTo(bad, "notes/stolen.md", secret));
    await assertRefused(w, `write over ${bad}`, writeTo(bad, null, secret));
  }
  for (const bad of [
    "../outside/new.md",
    "../new.md",
    "../../new.md",
    "notes/../../outside/new.md",
  ]) {
    await assertRefused(w, `write ${bad}`, writeAt(bad));
    await assertRefused(w, `move ${bad}`, moveTo("notes/held.md", bad, hashOf(HELD)));
  }
  assert.equal(await w.adapter.read(".obsidian/app.json" as VaultPath), null);
  assert.equal(await w.adapter.hash(".obsidian/app.json" as VaultPath), null);
});

test("S1 security, real disk: what Windows takes for another file is refused where a file would land", async (t) => {
  const paths = new VaultPaths();
  const windows = platformCapabilities({ platform: "windows", paths, fileLimit: null });
  const w = world(t, { adapter: { canHold: (file) => windows.canRepresent(file) } });
  const held = hashOf(HELD);
  for (const bad of WINDOWS_ONLY_PATHS) {
    await assertRefused(w, `write ${bad}`, writeAt(bad));
    await assertRefused(w, `write to ${bad}`, writeTo("notes/held.md", bad, held));
    await assertRefused(w, `move ${bad}`, moveTo("notes/held.md", bad, held));
    await assertRefused(w, `step ${bad}`, groupMove([step("notes/held.md", bad, held)]));
  }
  assert.deepEqual(new Set(w.refused.map((each) => each.why)), new Set(["not-here"]));
});

/** The short name Windows gives a folder, or null where the disk keeps none. */
function shortNameOf(folder: string): string | null {
  if (!WINDOWS) return null;
  try {
    const script =
      "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:S1_FOLDER).ShortName";
    const args = ["-NoProfile", "-NonInteractive", "-Command", script];
    const env = { ...process.env, S1_FOLDER: folder };
    const name = execFileSync("powershell.exe", args, { encoding: "utf8", env }).trim();
    return name === "" || name === path.basename(folder) ? null : name;
  } catch {
    return null;
  }
}

test("S1 security, real disk: a short name of Windows does not reach the settings folder", async (t) => {
  for (const followsLinks of [true, false]) {
    const w = world(t, { followsLinks });
    const short = shortNameOf(path.join(w.vault, ".obsidian"));
    if (short === null) {
      t.skip("this disk keeps no short names");
      return;
    }
    // The disk takes the short name for the hidden folder.
    assert.equal(readFileSync(w.io.full(`${short}/app.json`), "utf8"), SECRET);
    const secret = hashOf(SECRET);
    await assertRefused(w, "write", writeAt(`${short}/plugins/evil/main.js`));
    await assertRefused(w, "write beside", writeAt(`${short}/evil.json`));
    await assertRefused(w, "move", moveTo("notes/held.md", `${short}/held.md`, hashOf(HELD)));
    await assertRefused(w, "remove", removeAt(`${short}/app.json`, secret));
    await assertRefused(w, "move out", moveTo(`${short}/app.json`, "notes/app.json", secret));
    await assertRefused(
      w,
      "step",
      groupMove([step("notes/held.md", `${short}/held.md`, hashOf(HELD), ".sync-tmp/7-0")]),
    );
    assert.deepEqual(new Set(w.refused.map((each) => each.why)), new Set(["other-spelling"]));
  }
});

/**
 * A disk that keeps short names, where the real one keeps none: `OBSIDI~1` is `.obsidian` to every
 * call that opens a path, and no listing of a folder shows it. That is all a short name is.
 */
class ShortNameDisk extends DiskVaultIo {
  override full(file: string): string {
    const names = file.split("/").map((name) => (name === "OBSIDI~1" ? ".obsidian" : name));
    return super.full(names.join("/"));
  }
}

test("S1 security, real disk: a short name the disk is made to keep does not reach the settings folder", async (t) => {
  for (const followsLinks of [true, false]) {
    const w = world(t, { followsLinks, io: (vault, options) => new ShortNameDisk(vault, options) });
    assert.equal(readFileSync(w.io.full("OBSIDI~1/app.json"), "utf8"), SECRET);
    const secret = hashOf(SECRET);
    const held = hashOf(HELD);
    await assertRefused(w, "write", writeAt("OBSIDI~1/plugins/evil/main.js"));
    await assertRefused(w, "write beside", writeAt("OBSIDI~1/evil.json"));
    await assertRefused(w, "write over", writeTo("OBSIDI~1/app.json", null, secret));
    await assertRefused(w, "move", moveTo("notes/held.md", "OBSIDI~1/held.md", held));
    await assertRefused(w, "remove", removeAt("OBSIDI~1/app.json", secret));
    await assertRefused(w, "move out", moveTo("OBSIDI~1/app.json", "notes/app.json", secret));
    const out = groupMove([step("notes/held.md", "OBSIDI~1/held.md", held, ".sync-tmp/7-0")]);
    await assertRefused(w, "step", out);
    assert.deepEqual(new Set(w.refused.map((each) => each.why)), new Set(["other-spelling"]));
    // A name of that shape that is nobody's short name is an ordinary name.
    assert.equal((await w.adapter.applyIntent(writeAt("REPORT~1/a.md"))).kind, "applied");
  }
});

test("S1 security, real disk: a folder the app does not list is not reached in other letters", async (t) => {
  const w = world(t, {
    adapter: { settingsFolder: "config" },
    prepare: (vault) => {
      mkdirSync(path.join(vault, "config"));
      mkdirSync(path.join(vault, "notes", "~$locked"));
    },
  });
  // By the name of the settings folder, whatever the disk does with capital letters.
  await assertRefused(w, "settings", writeAt("config/plugins/evil/main.js"));
  await assertRefused(w, "settings in capitals", writeAt("CONFIG/plugins/evil/main.js"));
  if (!existsSync(path.join(w.vault, "NOTES"))) return;
  // A listed folder in other letters is refused too, as a clash of names, as it was before.
  await assertRefused(w, "listed", writeAt("NOTES/new.md"));
});

/** Makes a link to a folder: a junction on Windows, which needs no special right. */
function linkFolder(target: string, link: string): void {
  symlinkSync(target, link, WINDOWS ? "junction" : "dir");
}

test("S1 security, real disk: a link that points out of the vault is not followed", async (t) => {
  const w = world(t, {
    prepare: (vault, outside) => linkFolder(outside, path.join(vault, "linked")),
  });
  // The disk follows the link: the file outside is seen through it.
  assert.equal(readFileSync(w.io.full("linked/secret.md"), "utf8"), SECRET);
  const secret = hashOf(SECRET);
  const held = hashOf(HELD);
  await assertRefused(w, "write", writeAt("linked/new.md"));
  await assertRefused(w, "write deep", writeAt("linked/a/b/new.md"));
  await assertRefused(w, "write over", writeTo("linked/secret.md", null, secret));
  await assertRefused(w, "move in", moveTo("notes/held.md", "linked/held.md", held));
  await assertRefused(w, "move out", moveTo("linked/secret.md", "notes/secret.md", secret));
  await assertRefused(w, "remove", removeAt("linked/secret.md", secret));
  await assertRefused(w, "step", groupMove([step("notes/held.md", "linked/held.md", held)]));
  await assertRefused(
    w,
    "step out",
    groupMove([step("linked/secret.md", "notes/secret.md", secret, ".sync-tmp/7-0")]),
  );
  assert.deepEqual(new Set(w.refused.map((each) => each.why)), new Set(["link"]));
  assert.deepEqual(treeOf(w.outside), [`secret.md = ${Buffer.from(SECRET).toString("hex")}`]);
});

test("S1 security, real disk: a link to a hidden folder of the vault is not followed", async (t) => {
  const w = world(t, {
    prepare: (vault) => {
      linkFolder(path.join(vault, ".obsidian"), path.join(vault, "settings"));
      linkFolder(path.join(vault, ".obsidian", "plugins"), path.join(vault, "notes", "addons"));
    },
  });
  await assertRefused(w, "write", writeAt("settings/plugins/evil/main.js"));
  await assertRefused(w, "write deep", writeAt("notes/addons/evil/main.js"));
  await assertRefused(w, "remove", removeAt("settings/app.json", hashOf(SECRET)));
  await assertRefused(w, "move", moveTo("notes/held.md", "settings/held.md", hashOf(HELD)));
  assert.deepEqual(new Set(w.refused.map((each) => each.why)), new Set(["link"]));
});

test("S1 security, real disk: a link to a file outside the vault is not written through", async (t) => {
  let made = true;
  const w = world(t, {
    prepare: (vault, outside) => {
      try {
        symlinkSync(
          path.join(outside, "secret.md"),
          path.join(vault, "notes", "linked.md"),
          "file",
        );
      } catch {
        made = false;
      }
    },
  });
  if (!made) {
    t.skip("this account may not make a link to a file");
    return;
  }
  const secret = hashOf(SECRET);
  await assertRefused(w, "write over", writeTo("notes/linked.md", null, secret));
  await assertRefused(w, "remove", removeAt("notes/linked.md", secret));
  await assertRefused(w, "move", moveTo("notes/linked.md", "notes/taken.md", secret));
  assert.equal(readFileSync(path.join(w.outside, "secret.md"), "utf8"), SECRET);
});

test("S1 security, real disk: a link that stays in the vault at an ordinary folder still works", async (t) => {
  const w = world(t, {
    prepare: (vault) => linkFolder(path.join(vault, "notes"), path.join(vault, "alias")),
  });
  assert.equal((await w.adapter.applyIntent(writeAt("alias/new.md"))).kind, "applied");
  assert.deepEqual(new Uint8Array(readFileSync(path.join(w.vault, "notes", "new.md"))), EVIL);
  assert.deepEqual(w.refused, []);
});

test("S1 security, real disk: where the platform cannot follow links, a link out of the vault is not noticed", async (t) => {
  // The limit of the check, written down: without `realPath` only the letters of the path count.
  const w = world(t, {
    followsLinks: false,
    prepare: (vault, outside) => linkFolder(outside, path.join(vault, "linked")),
  });
  assert.equal((await w.adapter.applyIntent(writeAt("linked/new.md"))).kind, "applied");
  assert.equal(existsSync(path.join(w.outside, "new.md")), true);
});

test("S1 security, real disk: ordinary paths, deep folders, long names and other scripts still work", async (t) => {
  for (const followsLinks of [true, false]) {
    const w = world(t, { followsLinks });
    const read = (file: string): Uint8Array =>
      new Uint8Array(readFileSync(path.join(w.vault, file)));
    for (const good of GOOD_PATHS) {
      const moved = `moved/${good}`;
      const apply = async (name: string, intent: VaultIntent): Promise<void> => {
        const result = await w.adapter.applyIntent(intent);
        assert.equal(result.kind, "applied", `${name} ${good}`);
      };
      await apply("write", writeAt(good));
      assert.deepEqual(read(good), EVIL);
      await apply("move", moveTo(good, moved, EVIL_HASH));
      assert.deepEqual(read(moved), EVIL);
      assert.equal(existsSync(path.join(w.vault, good)), false);
      await apply("step", groupMove([step(moved, good, EVIL_HASH)]));
      // Staging: the member waits in the host's own hidden folder and comes back from it.
      await apply("step out", groupMove([step(good, moved, EVIL_HASH, ".sync-tmp/7-0")]));
      assert.deepEqual(read(".sync-tmp/7-0"), EVIL);
      assert.equal(existsSync(path.join(w.vault, good)), false);
      const back = groupMove([step(good, moved, EVIL_HASH, ".sync-tmp/7-0", "at-temporary")]);
      await apply("step back", back);
      assert.deepEqual(read(moved), EVIL);
      await apply("write to", writeTo(moved, good, EVIL_HASH, EVIL_HASH));
      await apply("remove", removeAt(good, EVIL_HASH));
      assert.equal(existsSync(path.join(w.vault, good)), false);
      assert.equal(existsSync(path.join(w.vault, moved)), false);
    }
    assert.deepEqual(w.refused, []);
    // A removed file and the source of a write to a new path both leave through the bin.
    assert.equal(w.io.trashed.length, 2 * GOOD_PATHS.length);
    // Nothing of the staging is left but its empty folders.
    assert.deepEqual(
      treeOf(path.join(w.vault, ".sync-tmp")).filter((line) => !line.endsWith("/")),
      [],
    );
    assert.equal(readFileSync(path.join(w.vault, ".obsidian", "app.json"), "utf8"), SECRET);
    assert.deepEqual(treeOf(w.outside), [`secret.md = ${Buffer.from(SECRET).toString("hex")}`]);
  }
});
