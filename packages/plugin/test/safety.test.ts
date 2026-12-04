/** Other sync tools, the comparison before the first sync, and the gate of a release build. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CompareInput,
  ConsentGate,
  cloudFolderOf,
  compareSides,
  DeviceReads,
  enabledIn,
  FILES_PAGE,
  FirstSyncStep,
  findOtherSync,
  GIT_PLUGINS,
  type LocalFile,
  NoConsent,
  type OtherSyncProbe,
  PREFERENCES_KEY,
  PreferenceStore,
  type ServerFile,
  SYNC_PLUGINS,
  unanswered,
  warningOf,
} from "#src/index.js";

function probe(
  files: Readonly<Record<string, string>>,
  vaultFolder: string | null = "/home/ana/Notes",
  settingsFolder = ".obsidian",
): OtherSyncProbe & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    vaultFolder,
    settingsFolder,
    adapter: {
      async exists(path: string) {
        asked.push(path);
        return path in files;
      },
      async read(path: string) {
        const text = files[path];
        if (text === undefined) throw new Error("no such file");
        return text;
      },
    },
  };
}

test("a vault inside a cloud folder is known by its path, on each platform's spelling", () => {
  const inside: [string, string][] = [
    ["/Users/ana/Library/Mobile Documents/iCloud~md~obsidian/Documents/Notes", "iCloud Drive"],
    ["/Users/ana/Library/Mobile Documents/com~apple~CloudDocs/Notes", "iCloud Drive"],
    ["/private/var/mobile/Library/Mobile Documents/iCloud~md~obsidian/Documents/N", "iCloud Drive"],
    ["C:\\Users\\Ana\\iCloudDrive\\Notes", "iCloud Drive"],
    ["C:\\Users\\Ana\\OneDrive\\Documents\\Notes", "OneDrive"],
    ["C:\\Users\\Ana\\OneDrive - Contoso\\Notes", "OneDrive"],
    ["/Users/ana/Library/CloudStorage/OneDrive-Personal/Notes", "OneDrive"],
    ["/Users/ana/Dropbox/Notes", "Dropbox"],
    ["D:\\Dropbox (Work)\\Notes", "Dropbox"],
    ["/Users/ana/Library/CloudStorage/Dropbox-Personal/Notes", "Dropbox"],
    ["G:\\My Drive\\Notes", "Google Drive"],
    ["/Users/ana/Library/CloudStorage/GoogleDrive-ana@example.org/My Drive/Notes", "Google Drive"],
    ["/Users/ana/Google Drive/Notes", "Google Drive"],
    ["/home/ana/Nextcloud/Notes", "Nextcloud"],
    ["/home/ana/pCloudDrive/Notes", "pCloud"],
    ["/Users/ana/Library/CloudStorage/ProtonDrive-ana@example.org/Notes", "Proton Drive"],
    ["/home/ana/MEGA/Notes", "MEGA"],
  ];
  for (const [path, name] of inside) assert.equal(cloudFolderOf(path)?.name, name, path);
  const outside = [
    "/home/ana/Notes",
    "C:\\Users\\Ana\\Documents\\Notes",
    "D:\\Vaults\\My Dropbox notes\\Notes",
    "/home/ana/onedrive-migration-notes/Notes",
    "/storage/emulated/0/Documents/Notes",
    "/home/ana/megaproject/Notes",
    "/home/ana/Boxes/Notes",
  ];
  for (const path of outside) assert.equal(cloudFolderOf(path), null, path);
});

test("every sign is named with what was seen and what can go wrong, and nothing is guessed", async () => {
  assert.deepEqual(await findOtherSync(probe({})), []);
  const settings = {
    ".obsidian/community-plugins.json": JSON.stringify([
      "dataview",
      "obsidian-livesync",
      "remotely-save",
      "obsidian-git",
    ]),
    ".obsidian/core-plugins.json": JSON.stringify({ sync: true, backlink: true, publish: false }),
  };
  const found = await findOtherSync(
    probe({ ...settings, ".stfolder": "", ".git": "" }, "C:\\Users\\Ana\\OneDrive\\Notes"),
  );
  assert.deepEqual(
    found.map((each) => each.id),
    [
      "folder:onedrive",
      "marker:syncthing",
      "core:sync",
      "plugin:obsidian-livesync",
      "plugin:remotely-save",
      "git:obsidian-git",
    ],
  );
  for (const each of found) {
    assert.ok(each.name.length > 0 && each.seen.endsWith(".") && each.risk.endsWith("."), each.id);
  }
  assert.match(found[0]?.seen ?? "", /inside the folder "OneDrive"/);
  assert.match(found[0]?.risk ?? "", /cannot tell that from you deleting/);
  assert.match(found[1]?.seen ?? "", /"\.stfolder", which Syncthing makes/);
  // The git plugin without a repository syncs nothing, and a repository alone is the person's own.
  const noRepo = await findOtherSync(probe(settings));
  assert.ok(!noRepo.some((each) => each.id.startsWith("git:")));
  const repoOnly = await findOtherSync(probe({ ".git": "" }));
  assert.deepEqual(repoOnly, []);
  // The older form of the core list, a settings folder of another name, and files that are broken.
  const older = await findOtherSync(
    probe({ "config/core-plugins.json": '["file-explorer","sync"]' }, null, "config"),
  );
  assert.deepEqual(
    older.map((each) => each.id),
    ["core:sync"],
  );
  assert.deepEqual(await findOtherSync(probe({ ".obsidian/core-plugins.json": "{ not json" })), []);
  assert.deepEqual(enabledIn('{"sync":false}'), []);
  assert.deepEqual(enabledIn("7"), []);
  // A marker of the tool whose folder was found already is not said twice.
  const twice = await findOtherSync(probe({ ".dropbox": "" }, "/Users/ana/Dropbox/Notes"));
  assert.deepEqual(
    twice.map((each) => each.id),
    ["folder:dropbox"],
  );
});

test("only the vault's own top folder and two settings files are asked for", async () => {
  const asking = probe({ ".obsidian/community-plugins.json": '["obsidian-git"]', ".git": "" });
  await findOtherSync(asking);
  for (const path of asking.asked) {
    assert.ok(!path.includes("..") && !path.startsWith("/"), path);
    const top = !path.includes("/");
    assert.ok(top || path.startsWith(".obsidian/"), path);
  }
  assert.ok(Object.keys(SYNC_PLUGINS).length >= 30);
  assert.ok(Object.keys(GIT_PLUGINS).includes("obsidian-git"));
  for (const id of [...Object.keys(SYNC_PLUGINS), ...Object.keys(GIT_PLUGINS)]) {
    assert.match(id, /^[a-z0-9-]+$/);
  }
});

test("an answer is kept for the signs it was given for, and a new sign asks again", async () => {
  const found = await findOtherSync(probe({ ".stfolder": "" }, "/home/ana/Dropbox/Notes"));
  assert.equal(unanswered(found, []).length, 2);
  assert.equal(unanswered(found, ["folder:dropbox"]).length, 1);
  assert.equal(unanswered(found, ["folder:dropbox", "marker:syncthing"]).length, 0);
});

const none = async (): Promise<boolean> => true;

function input(
  local: readonly LocalFile[],
  server: readonly ServerFile[],
  contents: Readonly<Record<string, string>> = {},
  more: Partial<CompareInput> = {},
): CompareInput & { read: string[] } {
  const read: string[] = [];
  return {
    read,
    local,
    server,
    hashOf: async (path) => {
      read.push(path);
      return contents[path] ?? null;
    },
    ceiling: null,
    limit: null,
    skipped: () => false,
    cannotHold: () => false,
    step: none,
    ...more,
  };
}

test("the two sides are counted by path, size and hash, and a file is read only when it must be", async () => {
  const local: LocalFile[] = [
    { path: "only here.md", size: 10 },
    { path: "Same.md", size: 5 },
    { path: "changed.md", size: 7 },
    { path: "same size.md", size: 4 },
    { path: "big.bin", size: 900 },
    { path: "Archive/old.md", size: 3 },
    { path: "unreadable.md", size: 6 },
  ];
  const server: ServerFile[] = [
    // The path differs in case only: it is the same file by the path rules.
    { path: "same.md", hash: "sha256:s", size: 5 },
    { path: "changed.md", hash: "sha256:c", size: 8 },
    { path: "same size.md", hash: "sha256:other", size: 4 },
    { path: "big.bin", hash: "sha256:b", size: 900 },
    { path: "only there.md", hash: "sha256:t", size: 20 },
    { path: "huge.mp4", hash: "sha256:h", size: 5_000 },
    { path: "what?.md", hash: "sha256:q", size: 2 },
    { path: "Archive/there.md", hash: "sha256:a", size: 1 },
    { path: "unreadable.md", hash: "sha256:u", size: 6 },
  ];
  const asked = input(
    local,
    server,
    { "Same.md": "sha256:s", "same size.md": "sha256:mine" },
    {
      ceiling: 500,
      limit: 1_000,
      skipped: (path) => path.startsWith("Archive/"),
      cannotHold: (path) => path.includes("?"),
    },
  );
  const found = await compareSides(asked);
  assert.deepEqual(found, {
    local: { files: 6, bytes: 932 },
    server: { files: 9, bytes: 5_946 },
    onlyHere: { files: 1, bytes: 10 },
    onlyServer: { files: 1, bytes: 20 },
    different: { files: 2, bytes: 11 },
    same: { files: 1, bytes: 5 },
    notCompared: 2,
    staysOnServer: 3,
    staysHere: 1,
  });
  // A file of another size is different without a read, and one too large to read is not read.
  assert.deepEqual(asked.read.sort(), ["Same.md", "same size.md", "unreadable.md"]);
});

test("the comparison ends at once when the person leaves, and reads nothing more", async () => {
  const local = Array.from({ length: 300 }, (_, i) => ({ path: `n${i}.md`, size: 1 }));
  const server = local.map((file) => ({ path: file.path, hash: "sha256:x", size: 1 }));
  let steps = 0;
  const asked = input(local, server, {}, { step: async () => ++steps < 5 });
  assert.equal(await compareSides(asked), null);
  assert.ok(asked.read.length <= 5, `${asked.read.length} files were read`);
});

const side = (files: number) => ({ files, bytes: files * 10 });
const counted = (
  local: number,
  server: number,
  common: number,
): Parameters<typeof warningOf>[0] => ({
  local: side(local),
  server: side(server),
  onlyHere: side(local - common),
  onlyServer: side(server - common),
  different: side(0),
  same: side(common),
  notCompared: 0,
  staysOnServer: 0,
  staysHere: 0,
});

test("two different vaults, and an empty side beside a large one, are warned of", () => {
  assert.equal(warningOf(counted(0, 0, 0)), null);
  assert.equal(warningOf(counted(0, 49, 0)), null, "a few files into an empty vault are usual");
  assert.equal(warningOf(counted(0, 50, 0)), "device-empty");
  assert.equal(warningOf(counted(50, 0, 0)), "server-empty");
  assert.equal(warningOf(counted(49, 0, 0)), null);
  assert.equal(warningOf(counted(200, 300, 0)), "different-vaults");
  assert.equal(warningOf(counted(200, 300, 19)), "different-vaults");
  assert.equal(warningOf(counted(200, 300, 20)), null, "one in ten of the smaller side");
  assert.equal(warningOf(counted(200, 3_000, 180)), null);
  assert.equal(warningOf(counted(19, 300, 0)), null, "too few files here to call it a vault");
  assert.equal(warningOf(counted(30, 19, 0)), null);
  assert.equal(warningOf(counted(20, 20, 1)), "different-vaults");
  assert.equal(warningOf(counted(20, 20, 2)), null);
});

function step(
  server:
    | { ok: true; value: readonly ServerFile[] }
    | { ok: false; problem: "not-supported" | "offline" | "refused" },
  local: readonly LocalFile[],
) {
  let drawn = 0;
  let now = 0;
  const made = new FirstSyncStep(
    {
      localFiles: () => local,
      serverFiles: async (seen) => {
        if (server.ok) seen(server.value.length);
        return server;
      },
      hashOf: async () => "sha256:x",
      ceiling: null,
      limit: null,
      skipped: () => false,
      cannotHold: () => false,
      pause: () => new Promise<void>((resolve) => setImmediate(resolve)),
      // Every look at the clock is 5 ms later: the work rests often.
      nowMs: () => {
        now += 5;
        return now;
      },
      otherSync: async () => [],
      serverName: "sync.example.org",
      vaultName: "Home",
    },
    () => {
      drawn++;
    },
  );
  return { made, drawn: () => drawn };
}

const settled = async (ready: () => boolean): Promise<void> => {
  for (let i = 0; i < 2_000 && !ready(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(ready(), "the comparison ended");
};

test("the step shows the comparison running, then numbers, and waits for a tick on a warning", async () => {
  const local = Array.from({ length: 120 }, (_, i) => ({ path: `mine/${i}.md`, size: 10 }));
  const server = Array.from({ length: 150 }, (_, i) => ({
    path: `theirs/${i}.md`,
    hash: "sha256:y",
    size: 20,
  }));
  const { made, drawn } = step({ ok: true, value: server }, local);
  made.begin();
  assert.equal(made.facts().state, "comparing");
  assert.equal(made.ready(), false, "nothing can be started while the comparison runs");
  assert.match(JSON.stringify(made.dialog()), /is being compared with \\"Home\\" on sync/);
  await settled(() => made.facts().state !== "comparing");
  const facts = made.facts();
  assert.equal(facts.state, "compared");
  assert.deepEqual(facts.onlyHere, { files: 120, bytes: 1_200 });
  assert.deepEqual(facts.onlyServer, { files: 150, bytes: 3_000 });
  assert.equal(facts.warning, "different-vaults");
  assert.ok(drawn() >= 2);
  const dialog = made.dialog();
  assert.equal(dialog.title, "Before the first sync");
  assert.equal(dialog.buttons[0]?.off, "Tick the box above first.");
  assert.equal(dialog.buttons[dialog.focus]?.label, "Not now", "the safe way has the focus");
  assert.match(JSON.stringify(dialog), /These look like two different vaults\. No file here/);
  assert.equal(made.ready(), false);
  assert.equal(made.act("first-sync-understand"), true);
  assert.equal(made.ready(), true);
  // Comparing again asks again.
  assert.equal(made.act("first-sync-again"), true);
  assert.equal(made.facts().understood, false);
  made.stop();
  assert.equal(made.act("close"), false);
});

test("a server that cannot list its files is said in plain words, and the start stays the person's", async () => {
  const local = [{ path: "a.md", size: 1_500 }];
  for (const [problem, words] of [
    ["not-supported", /older version and cannot list its files/],
    ["offline", /did not answer/],
    ["refused", /did not give its list/],
  ] as const) {
    const { made } = step({ ok: false, problem }, local);
    made.begin();
    await settled(() => made.facts().state !== "comparing");
    assert.equal(made.facts().state, "not-compared");
    const text = JSON.stringify(made.dialog());
    assert.match(text, words);
    assert.match(text, /1 file, 1\.5 KB/);
    assert.match(text, /Make sure \\"Home\\" on sync\.example\.org is the vault you mean/);
    assert.equal(made.ready(), true);
    assert.equal(made.facts().warning, null, "no warning is made of numbers that are not known");
  }
});

test("the list of the server's files is read page by page, and a broken answer is no list", async () => {
  const pages: Record<string, unknown> = {
    "": { files: [{ path: "a.md", hash: "sha256:a", size: 1 }, { path: 7 }], next: "p2" },
    p2: {
      files: [
        { path: "b.png", size: 2 },
        { path: "c.md", size: -1 },
      ],
      next: null,
    },
  };
  const bodies: string[] = [];
  const reads = (answer: (after: string) => { status: number; text: string }) =>
    new DeviceReads(
      async ({ url, body }) => {
        assert.equal(url, "https://sync.example.org/device/files");
        bodies.push(body ?? "");
        return answer((JSON.parse(body ?? "{}") as { after?: string }).after ?? "");
      },
      { address: "https://sync.example.org/", token: "t" },
    );
  const seen: number[] = [];
  const listed = await reads((after) => ({
    status: 200,
    text: JSON.stringify(pages[after]),
  })).files((count) => seen.push(count));
  assert.deepEqual(listed, {
    ok: true,
    value: [
      { path: "a.md", hash: "sha256:a", size: 1 },
      { path: "b.png", hash: null, size: 2 },
    ],
  });
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(JSON.parse(bodies[0] ?? ""), { limit: FILES_PAGE });
  assert.deepEqual(JSON.parse(bodies[1] ?? ""), { limit: FILES_PAGE, after: "p2" });
  const old = await reads(() => ({ status: 404, text: '{"error":"no-such-route"}' })).files();
  assert.deepEqual(old, { ok: false, problem: "not-supported" });
  const odd = await reads(() => ({ status: 200, text: '{"files":"all of them"}' })).files();
  assert.deepEqual(odd, { ok: false, problem: "refused" });
  const endless = await reads(() => ({ status: 200, text: '{"files":[],"next":"again"}' })).files();
  assert.deepEqual(endless, { ok: false, problem: "refused" });
});

test("the gate of a release build opens with the person's consent, kept for the vault", async () => {
  const kept = new Map<string, string>();
  const storage = {
    loadLocalStorage: (key: string): unknown => JSON.parse(kept.get(key) ?? "null") as unknown,
    saveLocalStorage: (key: string, data: unknown): void => {
      kept.set(key, JSON.stringify(data));
    },
  };
  const preferences = new PreferenceStore(storage);
  assert.equal(preferences.get().earlyVersionAcceptedMs, null);
  assert.equal(preferences.get().paused, false);
  assert.deepEqual(preferences.get().otherSyncAccepted, []);
  const gate = new ConsentGate(() => preferences.get().earlyVersionAcceptedMs !== null);
  assert.deepEqual(await gate.check(), { ok: false, why: "no-consent" });
  await assert.rejects(gate.fresh() as Promise<void>, NoConsent);
  preferences.setKept({ earlyVersionAcceptedMs: 1_700_000_000_000, paused: true });
  assert.deepEqual(await gate.check(), { ok: true });
  assert.equal(gate.fresh(), null);
  // The next start of Obsidian reads the same.
  const again = new PreferenceStore(storage);
  assert.equal(again.get().earlyVersionAcceptedMs, 1_700_000_000_000);
  assert.equal(again.get().paused, true);
  kept.set(PREFERENCES_KEY, JSON.stringify({ paused: "yes", otherSyncAccepted: ["a", 3, "a"] }));
  const odd = new PreferenceStore(storage);
  assert.equal(odd.get().paused, false);
  assert.deepEqual(odd.get().otherSyncAccepted, ["a"]);
});
