/** The release folder, and the rules of Obsidian's directory that a script can check. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { RELEASE_BEHAVIOUR } from "@obsidockd/plugin/build";
import { manifestProblems, releaseFiles } from "@obsidockd/plugin/release";

const GOOD = {
  id: "example-sync",
  name: "Example sync",
  version: "1.2.3",
  minAppVersion: "1.8.7",
  description: "Keep a vault in step with your own server.",
  author: "The contributors",
  isDesktopOnly: false,
};

test("the release folder holds the files a release needs, with one version", async () => {
  const { version, files } = await releaseFiles();
  assert.deepEqual(Object.keys(files), [
    "main.js",
    "manifest.json",
    "styles.css",
    "versions.json",
    "LICENSE",
    "README.md",
  ]);
  const manifest = JSON.parse(files["manifest.json"] ?? "{}") as Record<string, string>;
  const versions = JSON.parse(files["versions.json"] ?? "{}") as Record<string, string>;
  assert.equal(manifest.version, version);
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(versions[version], manifest.minAppVersion);
  assert.deepEqual(manifestProblems(manifest), [], "the manifest of today breaks no checked rule");
  assert.ok((files["main.js"] ?? "").length > 100_000);
  assert.match(files["styles.css"] ?? "", /\.itsyncs-/);
  assert.match(files.LICENSE ?? "", /MIT License/);
});

test("the one switch of the build chooses the behaviour, and is on", async () => {
  const [released, guarded] = await Promise.all([releaseFiles(), releaseFiles({ release: false })]);
  assert.notEqual(guarded.files["main.js"], released.files["main.js"]);
  const same = await releaseFiles({ release: true });
  assert.equal(same.files["main.js"], released.files["main.js"], "on is what a release is made of");
  assert.equal(RELEASE_BEHAVIOUR, true);
  assert.match(
    released.files["main.js"] ?? "",
    /^\/\* [^*]*MIT\. Not affiliated with Obsidian\. \*\//,
  );
  assert.doesNotMatch((released.files["main.js"] ?? "").slice(0, 200), /test vaults/);
  assert.match((guarded.files["main.js"] ?? "").slice(0, 200), /test vaults only/);
});

test("a manifest that breaks a rule of the directory is told which", () => {
  assert.deepEqual(manifestProblems(GOOD), []);
  const one = (change: Record<string, unknown>): string =>
    manifestProblems({ ...GOOD, ...change }).join(" ");
  assert.match(one({ id: "obsidian-example" }), /may not contain "obsidian"/);
  assert.match(one({ id: "example-plugin" }), /may not end with "plugin"/);
  assert.match(one({ id: "Example_2" }), /only lowercase letters and hyphens/);
  // A name that starts with "Obsi", as the product's first name did, is refused.
  assert.match(one({ name: "Obsinotes" }), /"Obsi-"/);
  assert.match(one({ name: "Notes for Obsidian" }), /"Obsidian"/);
  assert.match(one({ name: "Example Plugin" }), /the word "Plugin"/);
  assert.equal(one({ id: "itsyncs" }), "", "the id of today breaks no rule on ids");
  assert.match(one({ description: "Keep a vault in step" }), /end with a period/);
  assert.match(one({ description: `${"x".repeat(250)}.` }), /250 characters/);
  assert.match(one({ description: "This is a plugin that syncs." }), /"This is a plugin"/);
  assert.match(one({ version: "1.2" }), /form x\.y\.z/);
  assert.match(one({ isDesktopOnly: "no" }), /true or false/);
  assert.match(one({ minAppVersion: undefined }), /"minAppVersion" is missing/);
});
