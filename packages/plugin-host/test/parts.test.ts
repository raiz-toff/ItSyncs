/** Capabilities, text, the run guard, the path index and the hasher. */
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";
import {
  type SelectiveSyncRules,
  sha256ContentHash,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  createHarness,
  type DeviceCapabilitiesSubject,
  runDeviceCapabilitiesConformance,
} from "@obsidockd/protocol/testing";
import {
  type HostPlatform,
  pathForEveryPlatform,
  platformCapabilities,
  whyNotHere,
} from "#src/capabilities.js";
import { type LocksLike, webCryptoHasher, webLocksGuard } from "#src/host.js";
import { FakeClock, FakeVaultIo, NfcPathPolicy } from "#src/testing/index.js";
import { isHidden, PathIndex, vaultPathOf } from "#src/vault/path-index.js";
import { bytesOf, textOf } from "#src/vault/text.js";
import { idle } from "./support.js";

const path = (text: string): VaultPath => text as VaultPath;

test("each platform refuses the names it cannot store", () => {
  const can = (platform: HostPlatform, name: string): boolean =>
    platformCapabilities({
      platform,
      paths: new NfcPathPolicy(),
      fileLimit: null,
    }).canRepresent(path(name));
  const table: [string, Record<HostPlatform, boolean>][] = [
    ["a/b.md", { windows: true, macos: true, linux: true, android: true, ios: true }],
    ["Re: b.md", { windows: false, macos: false, linux: true, android: false, ios: false }],
    // One letter and a colon at the start could be a drive, so no vault takes it.
    ["a:b.md", { windows: false, macos: false, linux: false, android: false, ios: false }],
    ["a?.md", { windows: false, macos: true, linux: true, android: false, ios: true }],
    ["a./b.md", { windows: false, macos: true, linux: true, android: false, ios: true }],
    ["COM1.md", { windows: false, macos: true, linux: true, android: true, ios: true }],
    ["con/x.md", { windows: false, macos: true, linux: true, android: true, ios: true }],
    ["console.md", { windows: true, macos: true, linux: true, android: true, ios: true }],
    ["a\\b.md", { windows: false, macos: false, linux: false, android: false, ios: false }],
    ["tab\t.md", { windows: false, macos: false, linux: false, android: false, ios: false }],
    [".hidden/x.md", { windows: false, macos: false, linux: false, android: false, ios: false }],
    ["café.md", { windows: false, macos: false, linux: false, android: false, ios: false }],
    ["../x.md", { windows: false, macos: false, linux: false, android: false, ios: false }],
    [
      `${"é".repeat(130)}.md`,
      { windows: false, macos: false, linux: false, android: false, ios: false },
    ],
    ["x".repeat(256), { windows: false, macos: false, linux: false, android: false, ios: false }],
    // The whole list of device names, with any ending, and nothing that only looks like one.
    ["COM0.md", { windows: false, macos: true, linux: true, android: true, ios: true }],
    ["LPT\u00b9", { windows: false, macos: true, linux: true, android: true, ios: true }],
    ["CONIN$.txt", { windows: false, macos: true, linux: true, android: true, ios: true }],
    ["aux .tar.gz", { windows: false, macos: true, linux: true, android: true, ios: true }],
    ["COM10.md", { windows: true, macos: true, linux: true, android: true, ios: true }],
    ["note ", { windows: false, macos: true, linux: true, android: false, ios: true }],
  ];
  for (const [name, expected] of table) {
    for (const platform of Object.keys(expected) as HostPlatform[]) {
      assert.equal(can(platform, name), expected[platform], `${platform}: ${name.slice(0, 30)}`);
    }
  }
});

test("the longest path follows the vault's real folder, and a folder ends sooner than a file", () => {
  const can = (root: string | null, name: string): boolean =>
    platformCapabilities({
      platform: "windows",
      root,
      paths: new NfcPathPolicy(),
      fileLimit: null,
    }).canRepresent(path(name));
  const name = `notes/${"n".repeat(200)}.md`;
  assert.equal(can("C:\\V", name), true);
  assert.equal(can("C:\\Users\\Ana\\Documents\\A vault with a long name\\Notes", name), false);
  // With no folder told, a usual one of 80 characters is taken.
  assert.equal(can(null, `${"n".repeat(170)}.md`), true);
  assert.equal(can(null, `${"n".repeat(180)}.md`), false);
  // A folder may be 247 long with the vault's own, so that a short name still fits in it.
  assert.equal(can("C:\\V", `${"f".repeat(243)}/a.md`), false);
  assert.equal(can("C:\\V", `${"f".repeat(242)}/a.md`), true);
  const long = platformCapabilities({
    platform: "windows",
    root: "C:\\V",
    longPaths: true,
    paths: new NfcPathPolicy(),
    fileLimit: null,
  });
  assert.equal(long.canRepresent(path(`${"f".repeat(243)}/a.md`)), true);
});

test("why a path is not held here is one sentence, and a close name is offered", () => {
  const windows = { platform: "windows", root: "C:\\Vault" } as const;
  assert.equal(whyNotHere("notes/plan.md", windows), null);
  const colon = whyNotHere("notes/Re: plan.md", windows);
  assert.equal(colon?.reason, "forbidden-character");
  assert.equal(
    colon?.because,
    '"notes/Re: plan.md" cannot exist on Windows, because the name "Re: plan.md" contains ":".',
  );
  assert.equal(pathForEveryPlatform("notes/Re: plan.md"), "notes/Re- plan.md");
  assert.equal(pathForEveryPlatform("CON.md"), "CON_.md");
  assert.equal(pathForEveryPlatform("notes/plan.md"), null);
  assert.equal(whyNotHere("notes/Re: plan.md", { platform: "linux" }), null);
  assert.equal(whyNotHere("NUL.md", windows)?.reason, "reserved-name");
  assert.equal(whyNotHere("a\\b.md", windows)?.reason, "not-accepted");
  // The host's own two rules, each with words of its own.
  const hidden = whyNotHere("sub/.cache/x.md", { platform: "linux" });
  assert.equal(hidden?.reason, "hidden");
  assert.match(hidden?.because ?? "", /the name "\.cache" starts with a dot/);
  const apart = whyNotHere("cafe\u0301.md", { platform: "linux" });
  assert.equal(apart?.reason, "accents-apart");
  const tooLong = whyNotHere(`notes/${"n".repeat(250)}.md`, windows);
  assert.equal(tooLong?.reason, "path-too-long");
  assert.match(tooLong?.because ?? "", /it is 2\d\d characters long with the vault's own folder/);
});

test("the file limit and selective sync are pure answers", () => {
  const capabilities = platformCapabilities({
    platform: "android",
    paths: new NfcPathPolicy(),
    fileLimit: 100,
  });
  assert.equal(capabilities.fitsOnDevice(100), true);
  assert.equal(capabilities.fitsOnDevice(101), false);
  const rules = { excludedFolders: [path("Big")] };
  assert.equal(capabilities.inSelectiveSync(rules, path("big/x.md")), false);
  assert.equal(capabilities.inSelectiveSync(rules, path("bigger/x.md")), true);
});

test("the capabilities pass the shared kit", async () => {
  let rules: SelectiveSyncRules = { excludedFolders: [] };
  const subject: DeviceCapabilitiesSubject = {
    capabilities: platformCapabilities({
      platform: "windows",
      paths: new NfcPathPolicy(),
      fileLimit: 100,
    }),
    source: { selectiveSyncRules: () => structuredClone(rules) },
    setRules: (next) => {
      rules = next;
    },
    paths: [path("notes/a.md"), path("archive/b.md"), path("what?.md")],
    sizes: [1, 100, 101],
  };
  await runDeviceCapabilitiesConformance(
    createHarness({ make: () => subject, reopen: (same) => same }),
  );
});

test("only exactly valid UTF-8 without a byte order mark is text", () => {
  for (const text of ["", "plain", "Ångström ß", "日本語", "😀 and more", "a\u0000b", "￿"]) {
    assert.equal(textOf(utf8Encode(text)), text);
    assert.deepEqual(bytesOf(text), utf8Encode(text));
  }
  const long = "äb😀".repeat(20_000);
  assert.equal(textOf(utf8Encode(long)), long);
  const bad = [
    [0xff],
    [0xc3],
    [0xc0, 0x80],
    [0xe0, 0x80, 0x80],
    [0xed, 0xa0, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
    [0xf8, 0x88, 0x80, 0x80, 0x80],
    [0x80],
    [0xe2, 0x82],
    [0xef, 0xbb, 0xbf, 0x61],
  ];
  for (const bytes of bad) assert.equal(textOf(Uint8Array.from(bytes)), null, bytes.join(" "));
  assert.equal(bytesOf("\ud800"), null);
});

test("the guard holds one lock, and a platform without locks says so", async () => {
  const held = new Set<string>();
  const locks: LocksLike = {
    async request(name, _options, run) {
      if (held.has(name)) return run(null);
      held.add(name);
      await run({ name });
      held.delete(name);
      return undefined;
    },
  };
  const first = await webLocksGuard(locks, "store").acquire();
  assert.ok(typeof first === "object");
  assert.equal(await webLocksGuard(locks, "store").acquire(), "busy");
  first.release();
  await idle();
  assert.ok(typeof (await webLocksGuard(locks, "store").acquire()) === "object");
  assert.equal(await webLocksGuard(undefined, "store").acquire(), "unsupported");
  const failing: LocksLike = { request: () => Promise.reject(new Error("not allowed")) };
  assert.equal(await webLocksGuard(failing, "store").acquire(), "unsupported");
});

test("the WebCrypto hasher names the SHA-256 of exactly the given bytes", async () => {
  const hasher = webCryptoHasher((algorithm, bytes) =>
    webcrypto.subtle.digest(algorithm, bytes as Uint8Array<ArrayBuffer>),
  );
  const whole = utf8Encode("some longer content");
  const part = whole.subarray(5, 11);
  assert.equal(await hasher.hash(part), sha256ContentHash(part));
});

test("the index finds a file by its NFC path however the app spells it", () => {
  const io = new FakeVaultIo(new FakeClock(idle), { decomposes: true });
  io.seed("café/é.md", "x");
  const index = new PathIndex(io, new NfcPathPolicy());
  index.refresh();
  assert.equal(index.raw(path("café/é.md")), "café/é.md");
  assert.deepEqual(index.spellings(path("CAFÉ/É.md")), ["café/é.md"]);
  assert.equal(vaultPathOf("a\ud800"), null);
  assert.equal(isHidden("a/.b/c"), true);
  assert.equal(isHidden("a/b.c"), false);
});
