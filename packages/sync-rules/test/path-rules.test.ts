/**
 * The golden vectors of the path rules (specs/004-path-rules). A key that is stored must never
 * change, so a failure here is never answered by changing the expected value.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { PathPolicy, RevisionId, VaultPath } from "@obsidockd/protocol";
import {
  type ConflictCopyPathSubject,
  createHarness,
  type PathPolicyVectors,
  runConflictCopyPathConformance,
  runPathPolicyConformance,
} from "@obsidockd/protocol/testing";
import {
  ConflictCopyPaths,
  type CopyTime,
  conflictCopyName,
  copyTimeOf,
  endingOf,
  KEY_RULES,
  keyChange,
  localOnly,
  nameForEveryPlatform,
  nameNotes,
  PLATFORMS,
  type Platform,
  pathKey,
  pathProblem,
  planKeyConversion,
  platformProblem,
  platformProblems,
  standInKey,
  toNfc,
  toNfd,
  UNICODE_VERSION,
  utf8Bytes,
  VaultPaths,
  withoutInvisible,
} from "#src/index.js";

interface Golden {
  readonly rules: { readonly version: number; readonly unicode: string };
  readonly keys: readonly { readonly path: string; readonly key: string }[];
  readonly same: readonly { readonly a: string; readonly b: string; readonly same: boolean }[];
  readonly accepted: readonly string[];
  readonly refused: readonly { readonly path: string; readonly reason: string }[];
  readonly ancestors: readonly {
    readonly ancestor: string;
    readonly descendant: string;
    readonly isAncestor: boolean;
  }[];
  readonly platforms: readonly ({ readonly path: string } & Record<Platform, string | null>)[];
  readonly platformsWithRoot: readonly {
    readonly path: string;
    readonly platform: Platform;
    readonly root: string;
    readonly longPaths?: boolean;
    readonly problem: string | null;
  }[];
  readonly offers: readonly { readonly name: string; readonly offer: string }[];
  readonly copies: readonly {
    readonly original: string;
    readonly revision: string;
    readonly attempt: number;
    readonly device?: string;
    readonly when?: CopyTime;
    readonly copy: string;
  }[];
  readonly endings: readonly { readonly name: string; readonly ending: string }[];
  readonly stays: readonly { readonly path: string; readonly why: string | null }[];
  readonly notes: readonly { readonly name: string; readonly kinds: readonly string[] }[];
  readonly standIn: readonly {
    readonly path: string;
    readonly before: string;
    readonly after: string;
  }[];
  readonly conversion: { readonly livePaths: readonly string[]; readonly plan: unknown };
  readonly changedCodePoints: {
    readonly notSeen: number;
    readonly others: readonly {
      readonly codePoint: string;
      readonly before: string;
      readonly after: string;
    }[];
  };
}

const golden = JSON.parse(
  readFileSync(new URL("../../vectors/path-rules.json", import.meta.url), "utf8"),
) as Golden;

/** The digest of the key of every code point, one after the other. See the last test. */
const EVERY_KEY = "799500bdbc0e5521cfa3f2073631337aa6c1677cf3a66c2add31291b34537800";

const policy = new VaultPaths();
const copies = new ConflictCopyPaths();
const shown = (text: string): string => JSON.stringify(text.slice(0, 60));
const engineIsPinned = `${process.versions.unicode}.0` === UNICODE_VERSION;

test("the vectors are of these rules", () => {
  assert.deepEqual(golden.rules, KEY_RULES);
  assert.equal(UNICODE_VERSION, "17.0.0");
  assert.ok(golden.keys.length >= 800, "hundreds of keys");
});

test("golden keys", () => {
  for (const { path, key } of golden.keys) {
    assert.equal(pathKey(path), key, `key of ${shown(path)}`);
    assert.equal(pathKey(key), key, `the key of a key is itself: ${shown(path)}`);
    assert.equal(policy.canonicalKey(path as VaultPath), key);
  }
});

test("golden pairs: one file or two", () => {
  for (const { a, b, same } of golden.same) {
    assert.equal(policy.sameKey(a as VaultPath, b as VaultPath), same, `${shown(a)} ${shown(b)}`);
    assert.equal(policy.sameKey(b as VaultPath, a as VaultPath), same);
  }
});

test("what a vault takes and what it refuses, with the reason", () => {
  for (const path of golden.accepted) {
    assert.deepEqual(policy.check(path as VaultPath), { ok: true }, shown(path));
    assert.equal(pathProblem(path), null);
  }
  for (const { path, reason } of golden.refused) {
    assert.deepEqual(policy.check(path as VaultPath), { ok: false, reason }, shown(path));
    assert.equal(policy.inSyncedSet(path as VaultPath), false);
    const problem = pathProblem(path);
    assert.ok(problem !== null && problem.because.length > 10, "a sentence a person can act on");
  }
});

test("the kit of the port, on golden vectors", async () => {
  const vectors: PathPolicyVectors = {
    name: "golden",
    accepted: golden.accepted.filter((path) => path.length < 80).slice(0, 30),
    escapes: golden.refused
      .filter(({ reason }) => reason === "escapes-vault")
      .map(({ path }) => path),
    keys: golden.keys.filter((_, index) => index % 40 === 0),
    sameKey: golden.same.filter((_, index) => index % 5 === 0),
    ancestors: golden.ancestors,
    inSyncedSet: [
      { path: "a.md", inSet: true },
      { path: "Straße/Ärger.md", inSet: true },
      { path: "../a.md", inSet: false },
      { path: "​", inSet: false },
      { path: "\ud800.md", inSet: false },
    ],
  };
  const paths = (): PathPolicy => new VaultPaths();
  await runPathPolicyConformance(createHarness({ make: paths, reopen: paths }), vectors);
  const subject = (): ConflictCopyPathSubject => ({ policy: copies, paths: new VaultPaths() });
  await runConflictCopyPathConformance(createHarness({ make: subject, reopen: subject }));
});

test("what each platform cannot hold, with the reason", () => {
  for (const row of golden.platforms) {
    for (const platform of PLATFORMS) {
      const found = platformProblem(row.path, platform);
      assert.equal(found?.reason ?? null, row[platform], `${platform}: ${shown(row.path)}`);
      if (found !== null) {
        assert.equal(found.platform, platform);
        assert.match(found.because, /cannot (exist on|be synced)/);
      }
    }
    const cannot = PLATFORMS.filter((platform) => row[platform] !== null);
    assert.deepEqual(
      platformProblems(row.path).map((each) => each.platform),
      cannot,
    );
  }
  for (const { path, platform, root, longPaths, problem } of golden.platformsWithRoot) {
    const options = longPaths === undefined ? { root } : { root, longPaths };
    const found = platformProblem(path, platform, options);
    assert.equal(found?.reason ?? null, problem, `${platform} under ${root}: ${shown(path)}`);
  }
  const colon = platformProblem("notes/Re: plan.md", "windows");
  assert.equal(
    colon?.because,
    '"notes/Re: plan.md" cannot exist on Windows, because the name "Re: plan.md" contains ":".',
  );
  assert.equal(colon?.character, ":");
  assert.equal(colon?.name, "Re: plan.md");
  assert.equal(
    platformProblem("NUL.md", "windows")?.because,
    '"NUL.md" cannot exist on Windows, because "NUL" is the name of a device there, with any ending.',
  );
});

test("a name offered for every platform can exist on every platform", () => {
  for (const { name, offer } of golden.offers) {
    assert.equal(nameForEveryPlatform(name), offer, shown(name));
    assert.deepEqual(platformProblems(offer), []);
  }
  for (const row of golden.platforms) {
    for (const name of row.path.split("/")) {
      const offer = nameForEveryPlatform(name);
      const problems = platformProblems(offer).filter((each) => each.reason !== "path-too-long");
      // A name of marks alone can still be too long for an HFS+ disk.
      assert.deepEqual(
        problems.filter((each) => each.reason !== "name-too-long"),
        [],
        shown(name),
      );
    }
  }
});

test("golden names of conflict copies", () => {
  for (const { original, revision, attempt, device, when, copy } of golden.copies) {
    const facts = {
      ...(device === undefined ? {} : { device }),
      ...(when === undefined ? {} : { when }),
    };
    const actual = copies.candidate(original as VaultPath, revision as RevisionId, attempt, facts);
    assert.equal(actual, copy, `copy ${attempt} of ${shown(original)}`);
    assert.deepEqual(policy.check(actual), { ok: true });
    const name = actual.slice(actual.lastIndexOf("/") + 1);
    assert.ok(utf8Bytes(name) <= 255);
    const originalName = original.slice(original.lastIndexOf("/") + 1);
    assert.ok(name.endsWith(endingOf(originalName)), "the ending is kept");
  }
  for (const { name, ending } of golden.endings) assert.equal(endingOf(name), ending, name);
  assert.throws(() => conflictCopyName("a.md", "r" as RevisionId, 16), RangeError);
  assert.throws(() => copies.candidate("a.md" as VaultPath, "r" as RevisionId, -1), RangeError);
});

test("a copy in a folder with no room for a bracket keeps its ending and fits the room", () => {
  const revision = "kQ3xVb7TzmE1a9cR4nYw2g" as RevisionId;
  for (const attempt of [0, 5, 7, 15]) {
    for (const room of [4, 14, 25, 30, 33, 36]) {
      const name = conflictCopyName("a.md", revision, attempt, { device: "Pixel 8" }, room);
      assert.ok(name.length <= room, `${name} fits ${room}`);
      assert.ok(name.endsWith(".md") && name.length > 3, `${name} keeps its ending`);
    }
  }
  assert.equal(conflictCopyName("a.md", revision, 7, {}, 30), "kQ3xVb7TzmE1a9cR4nYw2g.md");
  assert.equal(conflictCopyName("a.md", revision, 0, {}, 14), "kQ3xVb7TzmE.md");
  assert.equal(
    conflictCopyName("a.md", revision, 7, {}, 36),
    "conflict 8 kQ3xVb7TzmE1a9cR4nYw2g.md",
  );
  // A room that cannot hold the ending and one letter: the ending is the part left out.
  assert.equal(conflictCopyName("a.md", revision, 0, {}, 3), "kQ3");
});

test("the flags of England, Scotland and Wales are three names, and tags elsewhere are not seen", () => {
  const flag = (region: string): string =>
    String.fromCodePoint(0x1f3f4, ...[...region].map((c) => 0xe0000 + c.charCodeAt(0)), 0xe007f);
  const keys = ["gbeng", "gbsct", "gbwls"].map((region) => pathKey(`${flag(region)}.md`));
  assert.equal(new Set([...keys, pathKey("🏴.md")]).size, 4);
  for (const key of keys) assert.equal(pathKey(key), key, "the key of a key is itself");
  assert.equal(pathKey(`${flag("gbsct")} Notes.MD`), `${flag("gbsct")} notes.md`);
  // A tag that follows no black flag, or comes after the flag's cancel tag, is still not seen.
  assert.equal(pathKey("a󠁧󠁢.md"), "a.md");
  assert.equal(pathKey(`${flag("gbeng")}󠁧.md`), `${flag("gbeng")}.md`);
  assert.equal(pathKey("😀󠁧󠁿.md"), "😀.md");
});

test("the calendar's date and time, by arithmetic alone", () => {
  assert.deepEqual(copyTimeOf(0), { year: 1970, month: 1, day: 1, hour: 0, minute: 0 });
  // 2026-12-02 08:20 UTC is 14:05 in Kathmandu.
  const moment = Date.UTC(2026, 11, 2, 8, 20, 59, 999);
  assert.deepEqual(copyTimeOf(moment, 345), { year: 2026, month: 12, day: 2, hour: 14, minute: 5 });
  assert.deepEqual(copyTimeOf(moment, -600), {
    year: 2026,
    month: 12,
    day: 1,
    hour: 22,
    minute: 20,
  });
  assert.deepEqual(copyTimeOf(Date.UTC(2028, 1, 29, 23, 59), 1), {
    year: 2028,
    month: 3,
    day: 1,
    hour: 0,
    minute: 0,
  });
  const next = random(41);
  for (let round = 0; round < 20_000; round++) {
    const ms = (next(4_000_000) - 500_000) * 86_400_000 * 0.01 + next(86_400_000);
    const ahead = next(1_681) - 840;
    const date = new Date(Math.floor(ms / 60_000) * 60_000 + ahead * 60_000);
    assert.deepEqual(
      copyTimeOf(ms, ahead),
      {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        hour: date.getUTCHours(),
        minute: date.getUTCMinutes(),
      },
      `${ms} ${ahead}`,
    );
  }
  const copy = new ConflictCopyPaths().candidate("plan.md" as VaultPath, "r" as RevisionId, 0, {
    device: "Pixel 8",
    when: copyTimeOf(moment, 345),
  });
  assert.equal(copy, "plan (conflict from Pixel 8, 2026-12-02 14.05).md");
});

test("what stays on a device, and what is told about a name", () => {
  for (const { path, why } of golden.stays) assert.equal(localOnly(path), why, path);
  assert.equal(localOnly("config/app.json", { settingsFolder: "config" }), "obsidian-settings");
  for (const { name, kinds } of golden.notes) {
    assert.deepEqual(
      nameNotes(name).map((note) => note.kind),
      kinds,
      shown(name),
    );
  }
  assert.equal(withoutInvisible("a​b‮.md"), "ab.md");
  assert.equal(withoutInvisible("क्‍ष.md"), "क्‍ष.md");
  assert.deepEqual(nameNotes("a​b.md"), [
    { kind: "invisible-character", at: 1, codePoint: "U+200B" },
  ]);
});

test("the keys of the stand-in rules and of these", () => {
  for (const { path, before, after } of golden.standIn) {
    const change = keyChange(path);
    assert.equal(change.after, after, shown(path));
    assert.equal(change.after, pathKey(path));
    assert.equal(change.before, standInKey(path));
    // The stand-in asked the engine, so its key is only sure on the engine the vectors were made on.
    if (engineIsPinned) {
      assert.equal(change.before, before, shown(path));
      assert.equal(change.changed, before !== after);
    }
  }
  const plan = planKeyConversion(golden.conversion.livePaths);
  const expected = golden.conversion.plan as typeof plan;
  assert.deepEqual(plan.rules, expected.rules);
  assert.deepEqual(plan.clashes, expected.clashes);
  assert.deepEqual(plan.refused, expected.refused);
  assert.ok(plan.clashes.length > 0 && plan.refused.length > 0);
  if (engineIsPinned) assert.deepEqual(plan.changed, expected.changed);
  const none = planKeyConversion(["a.md", "Notes/B.md", "Ärger.md", "한글.md"]);
  assert.deepEqual([none.changed, none.clashes, none.refused], [[], [], []]);
});

/** A small generator with a fixed seed, so a failure can be run again. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % below;
  };
}

const PIECES = [
  ..."aAbBiIkKsSzZ019 .-_()",
  ..."äÄöÖüÜßẞéÉçñåÅøœ",
  ..."İışŞğĞ",
  ..."σςΣαΑάΆᾳᾼΐι",
  ..."жЖёЁйЙ",
  ..."カガかがｶＡａ語",
  ..."한글가각",
  ..."कषनिीेक़ऱ",
  ..."ملاآیك",
  ..."שא",
  ..."ệếơớ",
  ..."\u{1f600}\u{1f468}\u{1f469}❤\u{1f1f3}\u{1f1f5}\u{1f3fd}",
  "́",
  "̈",
  "̇",
  "̣",
  "̧",
  "̂",
  "゙",
  "़",
  "्",
  "ّ",
  "ُ",
  "ָ",
  "ׁ",
  "ͅ",
  "ﬁ",
  "ſ",
  "K",
  "Å",
  "µ",
  "ǅ",
  "և",
  "Ꭰ",
  "ꭰ",
  "\u{10400}",
  "\u{10428}",
  " ",
  "　",
];
const UNSEEN = ["​", "‌", "‍", "️", "﻿", "­", "‮", "⁠"];

function randomName(next: (below: number) => number, longest = 12): string {
  let out = "";
  for (let length = 1 + next(longest); length > 0; length--) {
    out += PIECES[next(PIECES.length)] as string;
  }
  return out;
}

test("for any name: the key of a key is the key, and spelling and case do not change it", () => {
  const next = random(11);
  for (let round = 0; round < 20_000; round++) {
    const name = randomName(next);
    const key = pathKey(name);
    assert.equal(pathKey(key), key, shown(name));
    assert.equal(pathKey(toNfd(name)), key, `apart: ${shown(name)}`);
    assert.equal(pathKey(toNfc(name)), key, `together: ${shown(name)}`);
    assert.equal(pathKey(name.toLowerCase()), key, `small: ${shown(name)}`);
    assert.equal(pathKey(toNfd(name).toUpperCase()), key, `capitals: ${shown(name)}`);
    // The Greek iota below is a mark, and its capital is a letter: other marks then stand
    // elsewhere. Unicode takes capitals of the spelling with accents apart, as the line above does.
    if (!hasIotaBelow(name)) assert.equal(pathKey(name.toUpperCase()), key, shown(name));
    assert.equal(toNfc(key), key, "a key is in normal form C");
    const at = next(name.length + 1);
    const unseen = UNSEEN[next(UNSEEN.length)] as string;
    // Inside a pair of surrogates nothing can be put.
    if (name.charCodeAt(at) < 0xdc00 || name.charCodeAt(at) > 0xdfff) {
      assert.equal(pathKey(name.slice(0, at) + unseen + name.slice(at)), key, "nothing seen added");
    }
    const other = randomName(next);
    assert.equal(pathKey(`${name}/${other}`), `${key}/${pathKey(other)}`, "name by name");
    assert.equal(
      policy.isAncestor(name as VaultPath, `${toNfd(name)}/${other}` as VaultPath),
      true,
    );
    assert.notEqual(pathKey(`${name}1`), pathKey(`${name}2`));
  }
});

function hasIotaBelow(name: string): boolean {
  return toNfd(name).includes("ͅ");
}

/** What a disk that does not tell case apart does with a name, as closely as the engine can say. */
const DISKS: Readonly<Record<string, (name: string) => string>> = {
  // NTFS and exFAT: every 16-bit unit to its capital, when that is one unit. The iota below stays:
  // a disk formatted by Windows 11 does not take it for the letter (probed 2026-12-02).
  windows: (name) =>
    Array.from({ length: name.length }, (_, i) => {
      const unit = name.charAt(i);
      const upper = unit.toUpperCase();
      return upper.length === 1 && unit !== "ͅ" ? upper : unit;
    }).join(""),
  // APFS and HFS+: accents apart, then without case.
  mac: (name) => name.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD"),
  // Android and Linux with case folding: accents apart, nothing unseen, without case.
  android: (name) =>
    name
      .normalize("NFD")
      .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
      .toUpperCase()
      .toLowerCase()
      .normalize("NFD"),
  // Obsidian itself finds a file by its name in small letters.
  obsidian: (name) => name.toLowerCase(),
};

test("names a disk without case takes for one file have one key", () => {
  const next = random(23);
  const changes: ((name: string) => string)[] = [
    (name) => (hasIotaBelow(name) ? name : name.toUpperCase()),
    (name) => name.toLowerCase(),
    (name) => name.normalize("NFD"),
    (name) => name.normalize("NFC"),
    (name) => name.normalize("NFD").toUpperCase(),
    (name) => {
      const at = next(name.length);
      return name.slice(0, at) + name.slice(at, at + 1).toUpperCase() + name.slice(at + 1);
    },
    (name) => name.replace(/s/g, "ſ"),
    (name) => name.replace(/i/g, "ı"),
    (name) => name.replace(/I/g, "İ"),
    (name) => `${name}x`,
    (name) => name.replace(/a/g, "ä"),
  ];
  let one = 0;
  for (let round = 0; round < 30_000; round++) {
    const a = randomName(next, 6);
    const b = (changes[next(changes.length)] as (name: string) => string)(a);
    for (const [disk, form] of Object.entries(DISKS)) {
      if (form(a) !== form(b)) continue;
      one++;
      assert.equal(pathKey(a), pathKey(b), `${disk}: ${shown(a)} and ${shown(b)}`);
    }
  }
  assert.ok(one > 30_000, "most pairs were one file on some disk");
});

test("for any name: its conflict copies are free, readable and inside the limits", () => {
  const next = random(5);
  const when = { year: 2026, month: 12, day: 2, hour: 14, minute: 5 };
  for (let round = 0; round < 2_000; round++) {
    const folders = Array.from({ length: next(4) }, () => randomName(next, 30));
    const ending = [".md", "", ".canvas", ".tar.gz", ".PNG"][next(5)] as string;
    const name = `${randomName(next, 1 + next(120))}${ending}`;
    const original = [...folders, name].join("/") as VaultPath;
    if (!policy.check(original).ok) continue;
    const device = next(3) === 0 ? undefined : randomName(next, 50);
    const facts = {
      ...(device === undefined ? {} : { device }),
      ...(next(2) === 0 ? {} : { when }),
    };
    const keys = new Set<string>();
    for (let attempt = 0; attempt < 16; attempt++) {
      const copy = copies.candidate(
        original,
        "kQ3xVb7TzmE1a9cR4nYw2g" as RevisionId,
        attempt,
        facts,
      );
      assert.deepEqual(policy.check(copy), { ok: true }, shown(copy));
      assert.equal(policy.sameKey(copy, original), false);
      assert.ok(copy.endsWith(endingOf(name)), `${shown(copy)} keeps ${endingOf(name)}`);
      assert.ok(copy.includes("(conflict"));
      keys.add(policy.canonicalKey(copy));
      const copyName = copy.slice(copy.lastIndexOf("/") + 1);
      for (const platform of PLATFORMS) {
        if (platformProblem(name, platform) !== null) continue;
        const found = platformProblem(copyName, platform);
        assert.ok(
          found === null || found.reason === "path-too-long" || found.reason === "name-too-long",
          `${platform}: ${found?.because}`,
        );
      }
    }
    assert.equal(keys.size, 16);
  }
});

test("every code point: the normal forms are the engine's, and no key has changed", () => {
  const hash = createHash("sha256");
  let notSeen = 0;
  const others: { codePoint: string; after: string }[] = [];
  for (let point = 0; point <= 0x10ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const one = String.fromCodePoint(point);
    const key = pathKey(one);
    hash.update(`${key}\n`);
    if (point === 0x2f) continue;
    if (engineIsPinned) {
      if (toNfc(one) !== one.normalize("NFC") || toNfd(one) !== one.normalize("NFD")) {
        assert.fail(`normal form of U+${point.toString(16)}`);
      }
      if (key === standInKey(one)) continue;
      if (key === "") notSeen++;
      else
        others.push({ codePoint: point.toString(16).toUpperCase().padStart(4, "0"), after: key });
    }
  }
  assert.equal(hash.digest("hex"), EVERY_KEY, "the key of some code point has changed");
  if (engineIsPinned) {
    assert.equal(notSeen, golden.changedCodePoints.notSeen);
    assert.deepEqual(
      others,
      golden.changedCodePoints.others.map(({ codePoint, after }) => ({ codePoint, after })),
    );
  }
});
