import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_CATEGORIES,
  type FileRule,
  fileRule,
  type RuleContext,
} from "../src/file-rules.mjs";
import { mergeSettings } from "../src/settings-merge.mjs";

const context: RuleContext = {
  ownPluginId: "itsyncs",
  allowedPluginSettings: new Set(["dataview"]),
};

const never = (path: string, ctx: RuleContext = context): FileRule => fileRule(path, ctx);

describe("which files sync, and how", () => {
  it("the layout files never sync", () => {
    assert.deepEqual(never("workspace.json"), { sync: "never", reason: "device-layout" });
    assert.deepEqual(never("workspace-mobile.json"), { sync: "never", reason: "device-layout" });
  });

  it("this plugin's own folder never syncs, its settings least of all", () => {
    for (const file of ["data.json", "main.js", "manifest.json", "styles.css"]) {
      assert.deepEqual(never(`plugins/itsyncs/${file}`), { sync: "never", reason: "own-plugin" });
    }
    // Even when someone puts it on the allowed list.
    const ctx = { ...context, allowedPluginSettings: new Set(["itsyncs"]) };
    assert.deepEqual(never("plugins/itsyncs/data.json", ctx), {
      sync: "never",
      reason: "own-plugin",
    });
  });

  it("a plugin's settings sync only when the person allowed that plugin", () => {
    assert.equal(fileRule("plugins/dataview/data.json", context).sync, "keys");
    assert.equal(fileRule("plugins/omnisearch/data.json", context).sync, "never");
    // A plugin that was removed and left only its settings (seen: a sync plugin with its password).
    assert.equal(fileRule("plugins/obsidian-livesync/data.json", context).sync, "never");
  });

  it("plugin code is whole files; anything else in a plugin's folder stays", () => {
    assert.deepEqual(fileRule("plugins/dataview/main.js", context), {
      sync: "whole",
      category: "plugins",
    });
    assert.equal(fileRule("plugins/omnisearch/cache/index.bin", context).sync, "never");
    assert.equal(fileRule("plugins/dataview/data.json.bak", context).sync, "never");
  });

  it("themes and snippets are whole files", () => {
    assert.equal(fileRule("themes/Minimal/theme.css", context).sync, "whole");
    assert.equal(fileRule("themes/Minimal/manifest.json", context).sync, "whole");
    assert.equal(fileRule("snippets/wide.css", context).sync, "whole");
    assert.equal(fileRule("snippets/notes.txt", context).sync, "never");
  });

  it("conflict copies other sync tools left behind are never synced", () => {
    for (const name of [
      "workspace.sync-conflict-20261123-204904-ABCDEFG.json",
      "community-plugins (conflict 2026-08-10-23-49-33).json",
      "templates (1).json",
      "plugins/make-md/data (conflict 2026-09-10-23-44-31).json",
    ]) {
      assert.deepEqual(never(name), { sync: "never", reason: "other-sync-copy" }, name);
    }
  });

  it("an unknown file is listed as not synced, never guessed", () => {
    assert.deepEqual(never("some-new-file.json"), { sync: "never", reason: "unknown" });
    assert.deepEqual(never("icons/x.svg"), { sync: "never", reason: "unknown" });
  });

  it("core files have their categories and merge rules", () => {
    const cases: [string, string][] = [
      ["app.json", "main-settings"],
      ["types.json", "main-settings"],
      ["appearance.json", "appearance"],
      ["hotkeys.json", "hotkeys"],
      ["core-plugins.json", "core-plugins"],
      ["daily-notes.json", "core-plugins"],
      ["graph.json", "core-plugins"],
      ["community-plugins.json", "plugin-list"],
    ];
    for (const [path, category] of cases) {
      const rule = fileRule(path, context);
      assert.equal(rule.sync, "keys", path);
      if (rule.sync === "keys") assert.equal(rule.category, category, path);
    }
  });

  it("a key the person pinned to this device is not taken from another", () => {
    const ctx = { ...context, pinnedKeys: { "appearance.json": ["cssTheme"] } };
    const rule = fileRule("appearance.json", ctx);
    assert.equal(rule.sync, "keys");
    if (rule.sync !== "keys") return;
    assert.deepEqual(rule.rule.localKeys, ["cssTheme"]);
    assert.deepEqual(rule.rule.setKeys, ["enabledCssSnippets"]);
    const base = '{"cssTheme": "Minimal", "theme": "obsidian"}';
    const phone = '{"cssTheme": "Things", "theme": "obsidian"}';
    const server = '{"cssTheme": "Hairline", "theme": "moonstone"}';
    const r = mergeSettings(base, phone, server, rule.rule);
    assert.equal(r.kind, "merged");
    if (r.kind !== "merged") return;
    assert.deepEqual(JSON.parse(r.text), { cssTheme: "Things", theme: "moonstone" });
    assert.deepEqual(r.conflicts, []);
  });

  it("the defaults sync nothing that runs code or may hold a secret", () => {
    assert.equal(DEFAULT_CATEGORIES.plugins, false);
    assert.equal(DEFAULT_CATEGORIES["plugin-list"], false);
    assert.equal(DEFAULT_CATEGORIES["plugin-settings"], false);
    assert.equal(DEFAULT_CATEGORIES["main-settings"], true);
  });
});
