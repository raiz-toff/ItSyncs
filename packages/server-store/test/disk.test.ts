/** The plain tree as real files: what the kit's one storage layer cannot show. */
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import type { CanonicalKey, VaultPath } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import { decodeRecord, encodeRecord } from "#src/codec.js";
import { directoryNameOf, diskProblem, plainName, representable } from "#src/names.js";
import { SqliteServerStore } from "#src/store.js";
import { openOnDisk, ROOMY, type Subject, Workspace } from "./support/kit-subject.js";
import {
  at,
  commitFile,
  liveFiles,
  nextOperation,
  openVault,
  settle,
  text,
  transactionFor,
  VAULT,
} from "./support/writer.js";

const WINDOWS = process.platform === "win32";
const workspace = new Workspace();
after(() => workspace.end());

function vaultOnDisk(): Subject {
  const subject = openOnDisk(workspace);
  openVault(subject.store);
  return subject;
}

const real = (subject: { readonly directory: string }, name: string): string =>
  path.join(subject.directory, "vaults", VAULT, name);

function treeOf(subject: Subject, inside = ""): string[] {
  return readdirSync(real(subject, inside), { withFileTypes: true })
    .flatMap((entry) => {
      const name = inside === "" ? entry.name : `${inside}/${entry.name}`;
      return entry.isDirectory() ? [`${name}/`, ...treeOf(subject, name)] : [name];
    })
    .sort();
}

/** Whether this file system takes `a` and `A` for one file. */
function ignoresCase(): boolean {
  const directory = workspace.directory();
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "a"), "");
  return existsSync(path.join(directory, "A"));
}

const categories = (subject: Subject) =>
  subject.store.scanDisk(VAULT).map((finding) => [finding.path, finding.category]);

test("the plain tree and the journal agree after edits, moves, deletes and a restart", () => {
  const subject = vaultOnDisk();
  const { store } = subject;
  const a = commitFile(store, "notes/a.md", text("a"));
  const b = commitFile(store, "notes/deep/b.md", text("b"));
  const c = commitFile(store, "c.md", text("c"));
  settle(store);
  assert.deepEqual(treeOf(subject), [
    "c.md",
    "notes/",
    "notes/a.md",
    "notes/deep/",
    "notes/deep/b.md",
  ]);
  const move = (before: typeof a, to: string) => ({
    before,
    to: at(to),
    hash: before.contentHash,
    size: before.size,
  });
  store.commit(
    transactionFor(store, [move(a, "moved/a.md"), move(b, "moved/b.md")], nextOperation()),
  );
  commitFile(store, "c.md", null, c);
  const reopened = subject.reopen();
  settle(reopened.store);
  assert.deepEqual(treeOf(reopened), ["moved/", "moved/a.md", "moved/b.md"], "no folder is left");
  assert.equal(readFileSync(real(reopened, "moved/b.md"), "utf8"), "b");
  assert.deepEqual(reopened.store.scanDisk(VAULT), []);
  assert.deepEqual(
    [...liveFiles(reopened.store).keys()].sort(),
    ["moved/a.md", "moved/b.md"].map(at),
  );
});

test("a folder the user keeps files in is not removed or replaced", () => {
  const subject = vaultOnDisk();
  const note = commitFile(subject.store, "topic/note.md", text("note"));
  settle(subject.store);
  writeFileSync(real(subject, "topic/mine.txt"), "mine");
  commitFile(subject.store, "topic/note.md", null, note);
  settle(subject.store);
  assert.deepEqual(treeOf(subject), ["topic/", "topic/mine.txt"]);
  commitFile(subject.store, "topic", text("a file now"));
  const [step] = subject.store.readPending(VAULT);
  assert.ok(step);
  assert.deepEqual(subject.store.applyPlainFile(step), { kind: "failed", cause: "disk-changed" });
  assert.equal(readFileSync(real(subject, "topic/mine.txt"), "utf8"), "mine");
  rmSync(real(subject, "topic/mine.txt"));
  mkdirSync(real(subject, "topic/empty/deeper"), { recursive: true });
  assert.deepEqual(subject.store.applyPlainFile(step), { kind: "applied" }, "only empty folders");
  assert.equal(readFileSync(real(subject, "topic"), "utf8"), "a file now");
});

test("a move that changes only the case of a name keeps the file", () => {
  const subject = vaultOnDisk();
  const before = commitFile(subject.store, "notes/readme.md", text("read me"));
  settle(subject.store);
  const change = {
    before,
    to: at("notes/README.md"),
    hash: before.contentHash,
    size: before.size,
  };
  subject.store.commit(transactionFor(subject.store, [change], nextOperation()));
  settle(subject.store);
  assert.deepEqual(treeOf(subject), ["notes/", "notes/README.md"]);
  assert.equal(readFileSync(real(subject, "notes/README.md"), "utf8"), "read me");
  assert.deepEqual(subject.store.scanDisk(VAULT), []);
});

test("a name the user spelled in another case is the same file only where the disk says so", () => {
  const subject = vaultOnDisk();
  commitFile(subject.store, "a.md", text("a"));
  settle(subject.store);
  renameSync(real(subject, "a.md"), real(subject, "A.md"));
  const expected = ignoresCase()
    ? []
    : [
        [at("A.md"), "canonical-collision"],
        [at("a.md"), "missing"],
      ];
  assert.deepEqual(categories(subject), expected);
});

test("files whose canonical paths collide are flagged and neither is taken in", () => {
  /** Takes a hyphen for nothing, so that two names collide on every file system. */
  class LoosePaths extends ScriptedPathPolicy {
    override canonicalKey(name: VaultPath): CanonicalKey {
      return name.replaceAll("-", "") as CanonicalKey;
    }
  }
  const directory = workspace.directory();
  const store = SqliteServerStore.open({
    directory,
    paths: new LoosePaths(),
    diskSpace: () => ROOMY,
  });
  workspace.opened(store);
  openVault(store);
  commitFile(store, "kept.md", text("kept"));
  commitFile(store, "edited.md", text("edited"));
  settle(store);
  const here = { directory };
  writeFileSync(real(here, "ke-pt.md"), "other");
  writeFileSync(real(here, "ed-ited.md"), "other");
  writeFileSync(real(here, "edited.md"), "changed by the user");
  writeFileSync(real(here, "n-ew.md"), "one");
  writeFileSync(real(here, "ne-w.md"), "two");
  assert.deepEqual(
    store.scanDisk(VAULT).map((f) => [f.path, f.category, "otherPath" in f ? f.otherPath : null]),
    [
      [at("ed-ited.md"), "canonical-collision", at("edited.md")],
      [at("edited.md"), "canonical-collision", at("ed-ited.md")],
      [at("ke-pt.md"), "canonical-collision", at("kept.md")],
      [at("n-ew.md"), "canonical-collision", at("ne-w.md")],
      [at("ne-w.md"), "canonical-collision", at("n-ew.md")],
    ],
  );
});

test("names outside the synced set are left out, and names that are no path are flagged", () => {
  const directory = workspace.directory();
  const store = SqliteServerStore.open({
    directory,
    paths: new ScriptedPathPolicy({ outsideSyncedSet: [".trash"], rejected: ["bad.md"] }),
    diskSpace: () => ROOMY,
  });
  workspace.opened(store);
  openVault(store);
  const here = { directory };
  mkdirSync(real(here, ".trash"), { recursive: true });
  writeFileSync(real(here, ".trash/old.md"), "old");
  writeFileSync(real(here, "bad.md"), "bad");
  writeFileSync(real(here, "good.md"), "good");
  assert.deepEqual(
    store.scanDisk(VAULT).map((finding) => [finding.path, finding.category]),
    [
      [at("bad.md"), "unreadable"],
      [at("good.md"), "new-file"],
    ],
  );
});

/** Makes a link to a folder. A junction needs no right on Windows. */
const linkFolder = (target: string, link: string): void =>
  symlinkSync(target, link, WINDOWS ? "junction" : "dir");

test("a linked folder is flagged and never followed, read or written through", () => {
  const subject = vaultOnDisk();
  const { store, directory } = subject;
  const outside = path.join(directory, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "secret.md"), "secret");
  const before = commitFile(store, "linked/note.md", text("note"));
  settle(store);
  rmSync(real(subject, "linked"), { recursive: true });
  linkFolder(outside, real(subject, "linked"));
  assert.deepEqual(categories(subject), [
    [at("linked"), "symlink"],
    [at("linked/note.md"), "unreadable"],
  ]);
  commitFile(store, "linked/note.md", text("second"), before);
  commitFile(store, "linked/new.md", text("new"));
  for (const step of store.readPending(VAULT)) {
    assert.deepEqual(store.applyPlainFile(step), { kind: "failed", cause: "disk-changed" });
  }
  assert.throws(() =>
    store.storeContent({
      vault: VAULT,
      hash: before.contentHash,
      size: before.size,
      source: { kind: "disk", path: at("linked/secret.md") },
    }),
  );
  assert.deepEqual(readdirSync(outside), ["secret.md"], "nothing was written through the link");
  assert.equal(readFileSync(path.join(outside, "secret.md"), "utf8"), "secret");
});

test("a linked file is flagged and never replaced", { skip: WINDOWS }, () => {
  const subject = vaultOnDisk();
  const { store, directory } = subject;
  const outside = path.join(directory, "outside.md");
  writeFileSync(outside, "outside");
  const before = commitFile(store, "a.md", text("a"));
  settle(store);
  rmSync(real(subject, "a.md"));
  symlinkSync(outside, real(subject, "a.md"));
  symlinkSync(outside, real(subject, "b.md"));
  assert.deepEqual(categories(subject), [
    [at("a.md"), "symlink"],
    [at("b.md"), "symlink"],
  ]);
  commitFile(store, "a.md", text("second"), before);
  const [step] = store.readPending(VAULT);
  assert.ok(step);
  assert.deepEqual(store.applyPlainFile(step), { kind: "failed", cause: "disk-changed" });
  assert.equal(readFileSync(outside, "utf8"), "outside");
});

test("a file that cannot be read is flagged, and is not missing", () => {
  const subject = vaultOnDisk();
  commitFile(subject.store, "a.md", text("a"));
  settle(subject.store);
  const name = plainName(VAULT, at("a.md"));
  // The first call naming the file looks at it.
  subject.io.failNext(name, "EACCES");
  assert.deepEqual(categories(subject), [[at("a.md"), "unreadable"]]);
  assert.deepEqual(categories(subject), []);
});

const noPermissions = WINDOWS || process.getuid?.() === 0;

test("a folder that cannot be read flags itself and its files", { skip: noPermissions }, () => {
  const subject = vaultOnDisk();
  commitFile(subject.store, "shut/a.md", text("a"));
  settle(subject.store);
  chmodSync(real(subject, "shut"), 0);
  try {
    assert.deepEqual(categories(subject), [
      [at("shut"), "unreadable"],
      [at("shut/a.md"), "unreadable"],
    ]);
  } finally {
    chmodSync(real(subject, "shut"), 0o755);
  }
  assert.deepEqual(categories(subject), []);
});

test("a step cannot write where it has no permission", { skip: noPermissions }, () => {
  const subject = vaultOnDisk();
  const before = commitFile(subject.store, "shut/a.md", text("a"));
  settle(subject.store);
  commitFile(subject.store, "shut/a.md", text("b"), before);
  const [step] = subject.store.readPending(VAULT);
  assert.ok(step);
  chmodSync(real(subject, "shut"), 0o555);
  try {
    assert.deepEqual(subject.store.applyPlainFile(step), { kind: "failed", cause: "io" });
  } finally {
    chmodSync(real(subject, "shut"), 0o755);
  }
  assert.equal(readFileSync(real(subject, "shut/a.md"), "utf8"), "a");
  assert.deepEqual(subject.store.applyPlainFile(step), { kind: "applied" });
});

test("a folder the user put where a file was is a missing file, and its files are new", () => {
  const subject = vaultOnDisk();
  commitFile(subject.store, "a", text("a"));
  settle(subject.store);
  rmSync(real(subject, "a"));
  mkdirSync(real(subject, "a"));
  writeFileSync(real(subject, "a/inside.md"), "inside");
  assert.deepEqual(categories(subject), [
    [at("a"), "missing"],
    [at("a/inside.md"), "new-file"],
  ]);
});

test("a path that leads out of the vault fails its step and writes nothing", () => {
  const subject = vaultOnDisk();
  for (const name of ["../outside.md", "a//b.md", "/absolute.md", "nul\u0000.md"]) {
    commitFile(subject.store, name, text(name));
  }
  for (const step of subject.store.readPending(VAULT)) {
    assert.deepEqual(subject.store.applyPlainFile(step), { kind: "failed", cause: "io" });
  }
  assert.equal(existsSync(path.join(subject.directory, "vaults", "outside.md")), false);
  assert.equal(subject.store.readPending(VAULT).length, 4, "each stays pending");
});

test("names stay inside their directory on every system", () => {
  assert.equal(representable(at("notes/a.md"), "linux"), true);
  assert.equal(representable(at("a:b.md"), "linux"), true);
  for (const name of ["a:b.md", "con.md", "notes/NUL", "a\\b.md", "dot.", "space ", "tab\t"]) {
    assert.equal(representable(at(name), "win32"), false, name);
  }
  for (const name of ["", ".", "..", "a/../b", "a/", "/a", "\ud800.md"]) {
    assert.equal(representable(at(name), "linux"), false, name);
  }
  assert.equal(directoryNameOf("vault-one"), "vault-one");
  const odd = ["..", "a/b", "A", "a", "con", "uploads", "", ".tmp", "x".repeat(300), "é"];
  const names = odd.map(directoryNameOf);
  assert.equal(new Set(names.map((name) => name.toLowerCase())).size, odd.length, "all differ");
  for (const name of names) assert.match(name, /^(?:[a-z0-9][a-z0-9_-]*|~~?[0-9a-f]*)$/);
});

test("records come back from their text exactly", () => {
  const record = {
    seq: 9007199254740993n,
    digest: new Uint8Array([0, 255, 7]),
    nested: [{ none: null, yes: true, $bigint: "kept", $$: [1.5] }],
  };
  assert.deepEqual(decodeRecord(encodeRecord(record)), record);
});

test("two vaults keep their trees and their content apart", () => {
  const subject = vaultOnDisk();
  openVault(subject.store, "Vault One");
  commitFile(subject.store, "a.md", text("one"));
  settle(subject.store);
  assert.deepEqual(readdirSync(path.join(subject.directory, "vaults")).sort(), [
    ".obsidockd-tmp",
    VAULT,
  ]);
  assert.deepEqual(subject.store.scanDisk("Vault One"), []);
});

test("what each system's disk cannot hold as a plain file, with the reason in a sentence", () => {
  const hard = ["Re: plan.md", "CON.md", "note.", "a/aux.tar.gz", "what?.md", "end /x.md", "COM0"];
  for (const name of hard) {
    assert.match(String(diskProblem(at(name), "win32")), /cannot exist on Windows, because/, name);
    // Linux holds every name a vault takes, so a server in Docker writes each as a plain file.
    assert.equal(diskProblem(at(name), "linux"), null, name);
    assert.equal(diskProblem(at(name), "darwin"), null, name);
  }
  for (const name of ["plain.md", "Straße/❤.md", `deep/${"d".repeat(250)}/${"e".repeat(250)}.md`]) {
    assert.equal(diskProblem(at(name), "win32"), null, name);
  }
  // A name with nothing visible in it is a vault's matter, not the disk's.
  assert.equal(diskProblem(at("hidden/\u200b"), "win32"), null);
  for (const system of ["win32", "linux"]) {
    assert.match(String(diskProblem(at("a/../b"), system)), /cannot exist as a file/);
    assert.equal(representable(at("a/../b"), system), false);
  }
});
