import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  changedKeys,
  type Json,
  type JsonObject,
  mergeNameLists,
  mergeSettings,
  SETTINGS_MAX_BYTES,
  SETTINGS_MAX_DEPTH,
  sameJson,
  undoStaleWriteBack,
} from "../src/settings-merge.mjs";

const sample = (name: string): string =>
  readFileSync(new URL(`../../samples/${name}`, import.meta.url), "utf8");

/** Writes the way Obsidian does: two spaces, no final line break. */
const write = (value: Json): string => JSON.stringify(value, null, 2);

/** The sample with some keys changed. `undefined` removes a key. */
function edit(text: string, changes: Record<string, Json | undefined>): string {
  const value = { ...(JSON.parse(text) as JsonObject) } as Record<string, Json>;
  for (const [key, to] of Object.entries(changes)) {
    if (to === undefined) delete value[key];
    else value[key] = to;
  }
  return write(value);
}

function merged(result: ReturnType<typeof mergeSettings>) {
  assert.equal(result.kind, "merged", JSON.stringify(result));
  if (result.kind !== "merged") throw new Error("not merged");
  return { ...result, value: JSON.parse(result.text.replace(/^﻿/, "")) as JsonObject };
}

describe("two devices change different settings", () => {
  it("both keep their change (app.json)", () => {
    const base = sample("app.json");
    const laptop = edit(base, { showLineNumber: true });
    const phone = edit(base, { readableLineLength: false });
    const r = merged(mergeSettings(base, laptop, phone));
    assert.equal(r.value.showLineNumber, true);
    assert.equal(r.value.readableLineLength, false);
    assert.deepEqual(r.conflicts, []);
    assert.equal(r.sameAsMine, false);
    assert.equal(r.sameAsTheirs, false);
  });

  it("the same answer from both sides of the merge", () => {
    const base = sample("app.json");
    const a = edit(base, { showLineNumber: true, attachmentFolderPath: "Files" });
    const b = edit(base, { readableLineLength: false, vimMode: true });
    const ab = merged(mergeSettings(base, a, b));
    const ba = merged(mergeSettings(base, b, a));
    assert.ok(sameJson(ab.value, ba.value));
  });

  it("a key one side added and a key the other removed (core-plugins.json)", () => {
    const base = sample("core-plugins.json");
    const laptop = edit(base, { "random-note": true });
    const phone = edit(base, { webviewer: undefined });
    const r = merged(mergeSettings(base, laptop, phone));
    assert.equal(r.value["random-note"], true);
    assert.equal("webviewer" in r.value, false);
  });

  it("a removed default hotkey (an empty list) is not the same as no entry", () => {
    const base = sample("hotkeys.json");
    const laptop = edit(base, { "app:go-back": undefined });
    const r = merged(mergeSettings(base, laptop, base));
    assert.equal("app:go-back" in r.value, false);
    const phone = edit(base, { "editor:toggle-bold": [] });
    const r2 = merged(mergeSettings(base, base, phone));
    assert.deepEqual(r2.value["editor:toggle-bold"], []);
  });

  it("null and a missing key are different values", () => {
    const base = write({ a: 1 });
    const r = merged(mergeSettings(base, write({ a: null }), base));
    assert.equal(r.value.a, null);
    assert.equal("a" in r.value, true);
  });
});

describe("two devices change the same setting", () => {
  it("to the same value: no conflict", () => {
    const base = sample("app.json");
    const both = edit(base, { foldHeading: false });
    const r = merged(mergeSettings(base, both, both));
    assert.deepEqual(r.conflicts, []);
    assert.equal(r.sameAsMine, true);
    assert.equal(r.sameAsTheirs, true);
  });

  it("to different values: the server's value stays, and the other is told", () => {
    const base = sample("appearance.json");
    const phone = edit(base, { cssTheme: "Things" });
    const server = edit(base, { cssTheme: "Hairline" });
    const r = merged(mergeSettings(base, phone, server));
    assert.equal(r.value.cssTheme, "Hairline");
    assert.deepEqual(r.conflicts, [
      { path: ["cssTheme"], base: "Minimal", mine: "Things", theirs: "Hairline", kept: "theirs" },
    ]);
  });

  it("the winner can be this device instead, as Obsidian Sync does", () => {
    const base = sample("appearance.json");
    const r = merged(
      mergeSettings(
        base,
        edit(base, { theme: "moonstone" }),
        edit(base, { theme: "obsidian-dark" }),
        {},
        {
          winner: "mine",
        },
      ),
    );
    assert.equal(r.value.theme, "moonstone");
    assert.equal(r.conflicts[0]?.kept, "mine");
  });

  it("one side changed a key the other removed: the server's side stays", () => {
    const base = sample("daily-notes.json");
    const mineRemoved = edit(base, { template: undefined });
    const theirsChanged = edit(base, { template: "Templates/Day" });
    const r = merged(mergeSettings(base, mineRemoved, theirsChanged));
    assert.equal(r.value.template, "Templates/Day");
    assert.equal(r.conflicts[0]?.mine, undefined);
    const r2 = merged(mergeSettings(base, theirsChanged, mineRemoved));
    assert.equal("template" in r2.value, false);
    assert.equal(r2.conflicts[0]?.theirs, undefined);
  });

  it("both removed the same key: it stays removed", () => {
    const base = sample("daily-notes.json");
    const gone = edit(base, { format: undefined });
    const r = merged(mergeSettings(base, gone, gone));
    assert.equal("format" in r.value, false);
    assert.deepEqual(r.conflicts, []);
  });

  it("both added the same new key with different values", () => {
    const base = sample("app.json");
    const r = merged(
      mergeSettings(base, edit(base, { vimMode: true }), edit(base, { vimMode: false })),
    );
    assert.equal(r.value.vimMode, false);
    assert.equal(r.conflicts[0]?.base, undefined);
  });

  it("only the top level is merged: two changes inside one object value are a conflict", () => {
    const base = write({ panel: { width: 300, open: true } });
    const r = merged(
      mergeSettings(
        base,
        write({ panel: { width: 400, open: true } }),
        write({ panel: { width: 300, open: false } }),
      ),
    );
    assert.deepEqual(r.value.panel, { width: 300, open: false });
    assert.equal(r.conflicts.length, 1);
  });

  it("a list value is one value: two edits of one list are a conflict, not a mix", () => {
    const base = write({ colorGroups: [{ query: "tag:#a", color: 1 }] });
    const mine = write({ colorGroups: [{ query: "tag:#a", color: 2 }] });
    const theirs = write({
      colorGroups: [
        { query: "tag:#a", color: 1 },
        { query: "tag:#b", color: 3 },
      ],
    });
    const r = merged(mergeSettings(base, mine, theirs));
    assert.deepEqual(r.value.colorGroups, JSON.parse(theirs).colorGroups);
    assert.equal(r.conflicts.length, 1);
  });
});

describe("files merged one level deeper or name by name", () => {
  it("types.json: two new property types on two devices are both kept", () => {
    const base = sample("types.json");
    const t = JSON.parse(base) as { types: Record<string, string> };
    const laptop = write({ types: { ...t.types, mood: "text" } });
    const phone = write({ types: { ...t.types, rating: "text" } });
    const rule = { nested: { types: {} } };
    const r = merged(mergeSettings(base, laptop, phone, rule));
    const types = r.value.types as Record<string, string>;
    assert.equal(types.mood, "text");
    assert.equal(types.rating, "text");
    assert.deepEqual(r.conflicts, []);
    // Without the rule, the two changes meet at the top and one is lost to a conflict.
    const flat = merged(mergeSettings(base, laptop, phone));
    assert.equal(flat.conflicts.length, 1);
    // A conflict deep inside names the whole path.
    const r2 = merged(
      mergeSettings(
        base,
        write({ types: { ...t.types, due: "datetime" } }),
        write({ types: { ...t.types, due: "text" } }),
        rule,
      ),
    );
    assert.deepEqual(r2.conflicts[0]?.path, ["types", "due"]);
  });

  it("community-plugins.json: a plugin turned on here and another turned off there", () => {
    const base = sample("community-plugins.json");
    const list = JSON.parse(base) as string[];
    const laptop = write([...list, "obsidian-excalidraw-plugin"]);
    const phone = write(list.filter((id) => id !== "omnisearch"));
    const r = merged(mergeSettings(base, laptop, phone, { rootIsSet: true }));
    const out = JSON.parse(r.text) as string[];
    assert.ok(out.includes("obsidian-excalidraw-plugin"));
    assert.ok(!out.includes("omnisearch"));
    assert.equal(out.length, list.length);
    assert.deepEqual(r.conflicts, []);
  });

  it("community-plugins.json: an old list from a device that was away does not turn plugins off", () => {
    // Seen in a real vault: a conflict copy holding 5 of the 13 plugins. Whole-file sync would
    // have turned 8 plugins off on every device. With a base, only real removals count.
    const base = write(["dataview", "make-md", "calendar", "omnisearch", "homepage"]);
    const awayDevice = base; // it changed nothing
    const server = write([
      "dataview",
      "make-md",
      "calendar",
      "omnisearch",
      "homepage",
      "tasks",
      "tracker",
    ]);
    const r = merged(mergeSettings(base, awayDevice, server, { rootIsSet: true }));
    assert.deepEqual(JSON.parse(r.text), JSON.parse(server));
  });

  it("community-plugins.json without a base: nothing is turned off, the lists are joined", () => {
    const r = merged(
      mergeSettings(null, write(["a", "b"]), write(["b", "c"]), { rootIsSet: true }),
    );
    assert.deepEqual(JSON.parse(r.text), ["b", "c", "a"]);
  });

  it("a list file that holds something else than names is refused", () => {
    const r = mergeSettings(null, write(["a", 1]), write(["a"]), { rootIsSet: true });
    assert.deepEqual(r, { kind: "refused", reason: "not-same-shape" });
    const dup = mergeSettings(null, write(["a", "a"]), write(["a"]), { rootIsSet: true });
    assert.equal(dup.kind, "refused");
  });

  it("appearance.json: snippets turned on on two devices are both on", () => {
    const base = sample("appearance.json");
    const snippets = (JSON.parse(base) as { enabledCssSnippets: string[] }).enabledCssSnippets;
    const laptop = edit(base, { enabledCssSnippets: [...snippets, "cards"] });
    const phone = edit(base, { enabledCssSnippets: snippets.filter((s) => s !== "home") });
    const r = merged(mergeSettings(base, laptop, phone, { setKeys: ["enabledCssSnippets"] }));
    assert.deepEqual(r.value.enabledCssSnippets, ["wide-page", "tokens", "cards"]);
    assert.deepEqual(r.conflicts, []);
  });

  it("mergeNameLists keeps the server's order and adds this device's new names at the end", () => {
    assert.deepEqual(mergeNameLists(["a", "b", "c"], ["c", "a", "x"], ["b", "a", "c", "y"]), [
      "a",
      "c",
      "y",
      "x",
    ]);
  });
});

describe("keys that belong to this device", () => {
  const graph = { localKeys: ["scale", "close", "collapse-filter"] };

  it("are never taken from another device (graph zoom)", () => {
    const base = sample("graph.json");
    const mine = edit(base, { scale: 0.5 });
    const theirs = edit(base, { scale: 2, repelStrength: 12 });
    const r = merged(mergeSettings(base, mine, theirs, graph));
    assert.equal(r.value.scale, 0.5);
    assert.equal(r.value.repelStrength, 12);
    assert.deepEqual(r.conflicts, []);
  });

  it("and are not filled in from another device when this device has none", () => {
    const base = write({ a: 1 });
    const r = merged(mergeSettings(base, base, write({ a: 1, scale: 3 }), graph));
    assert.equal("scale" in r.value, false);
  });

  it("a change of only such keys is not a change to send", () => {
    const base = sample("graph.json");
    assert.deepEqual(changedKeys(base, edit(base, { scale: 1.7, close: false }), graph), []);
    assert.deepEqual(changedKeys(base, edit(base, { scale: 1.7, linkDistance: 200 }), graph), [
      ["linkDistance"],
    ]);
  });
});

describe("Obsidian writing a file again by itself", () => {
  it("another key order, other spacing, CRLF, a BOM: no change", () => {
    const base = sample("core-plugins.json");
    const value = JSON.parse(base) as JsonObject;
    const reordered = JSON.stringify(
      Object.fromEntries(Object.entries(value).reverse()),
      null,
      "\t",
    );
    const crlf = `﻿${base.replace(/\n/g, "\r\n")}\r\n`;
    for (const now of [reordered, crlf, JSON.stringify(value)]) {
      assert.deepEqual(changedKeys(base, now), []);
      const r = merged(mergeSettings(base, now, base));
      assert.equal(r.sameAsMine, true);
      assert.equal(r.sameAsTheirs, true);
      assert.equal(r.text, now, "nothing is rewritten");
    }
  });

  it("a merged file keeps this device's spacing and line endings", () => {
    const base = write({ a: 1, b: 2 });
    const mine = `${JSON.stringify({ a: 5, b: 2 }, null, "\t").replace(/\n/g, "\r\n")}\r\n`;
    const r = merged(mergeSettings(base, mine, write({ a: 1, b: 7 })));
    assert.equal(r.text, '{\r\n\t"a": 5,\r\n\t"b": 7\r\n}\r\n');
  });

  it("a merged file keeps this device's key order, and new keys come at the end", () => {
    const base = write({ b: 1, a: 1 });
    const r = merged(mergeSettings(base, write({ b: 2, a: 1 }), write({ a: 1, c: 3, b: 1 })));
    assert.deepEqual(Object.keys(r.value), ["b", "a", "c"]);
  });

  it("changedKeys names each changed key once, and a whole new file as its keys", () => {
    const base = sample("app.json");
    assert.deepEqual(changedKeys(base, edit(base, { foldHeading: false, vimMode: true })), [
      ["foldHeading"],
      ["vimMode"],
    ]);
    assert.deepEqual(changedKeys(null, write({ x: 1 })), [[]]);
    assert.equal(changedKeys(base, "{"), null);
  });
});

describe("a broken file never spreads", () => {
  it("this device's file is empty, cut short or not JSON: refused, nothing merged", () => {
    const base = sample("app.json");
    for (const bad of ["", "   ", base.slice(0, 40), '{"a": 1,}', "undefined"]) {
      assert.deepEqual(mergeSettings(base, bad, base), {
        kind: "refused",
        reason: "mine-not-json",
      });
    }
  });

  it("the server's file is not JSON: refused", () => {
    assert.deepEqual(mergeSettings(null, "{}", "{"), {
      kind: "refused",
      reason: "theirs-not-json",
    });
  });

  it("a base that cannot be read counts as no base, so nothing is removed", () => {
    const r = merged(mergeSettings("{broken", write({ a: 1 }), write({ b: 2 })));
    assert.deepEqual(r.value, { a: 1, b: 2 });
  });

  it("an object on one side and a list on the other is refused", () => {
    assert.deepEqual(mergeSettings(null, "{}", "[]"), {
      kind: "refused",
      reason: "not-same-shape",
    });
  });

  it("a file nested deeper than the limit is refused before it is parsed", () => {
    const deep = `${"[".repeat(100_000)}${"]".repeat(100_000)}`;
    assert.deepEqual(mergeSettings(null, deep, "[]"), { kind: "refused", reason: "too-deep" });
    const atLimit = `${"[".repeat(SETTINGS_MAX_DEPTH)}${"]".repeat(SETTINGS_MAX_DEPTH)}`;
    assert.equal(mergeSettings(null, atLimit, atLimit).kind, "merged");
    // Brackets inside a string do not count.
    assert.equal(mergeSettings(null, write({ s: "[".repeat(500) }), "{}").kind, "merged");
  });

  it("a file larger than the limit is refused", () => {
    const big = write({ s: "x".repeat(SETTINGS_MAX_BYTES) });
    assert.deepEqual(mergeSettings(null, big, "{}"), { kind: "refused", reason: "too-large" });
  });
});

describe("a device meets the server for the first time (no base)", () => {
  it("keeps every key either side has, removes nothing, and the server wins a disagreement", () => {
    const phone = write({ theme: "moonstone", cssTheme: "Things", showRibbon: true });
    const server = write({ theme: "obsidian", accentColor: "#7c3aed", showRibbon: true });
    const r = merged(mergeSettings(null, phone, server));
    assert.deepEqual(r.value, {
      theme: "obsidian",
      cssTheme: "Things",
      showRibbon: true,
      accentColor: "#7c3aed",
    });
    assert.deepEqual(
      r.conflicts.map((c) => c.path),
      [["theme"]],
    );
  });
});

describe("odd keys and values", () => {
  it("a key called __proto__ stays a plain key and changes no object", () => {
    const base = '{"a": 1}';
    const mine = '{"a": 1, "__proto__": {"polluted": true}}';
    const r = mergeSettings(base, mine, '{"a": 2}');
    assert.equal(r.kind, "merged");
    if (r.kind !== "merged") return;
    const value = JSON.parse(r.text) as JsonObject;
    assert.ok(Object.hasOwn(value, "__proto__"));
    assert.equal(value.a, 2);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("keys that differ only in case or accents are different keys", () => {
    const composed = "Ärger";
    const apart = `A${String.fromCharCode(0x308)}rger`;
    const base = write({ [composed]: 1 });
    const mine = write({ [composed]: 1, [apart]: 2, ärger: 4 });
    const r = merged(mergeSettings(base, mine, write({ [composed]: 3 })));
    assert.equal(r.value[composed], 3);
    assert.equal(r.value[apart], 2);
    assert.equal(r.value.ärger, 4);
  });

  it("a whole file that is one plain value", () => {
    const r = merged(mergeSettings("1", "2", "1"));
    assert.equal(r.text, "2");
    const c = merged(mergeSettings("1", "2", "3"));
    assert.equal(c.text, "3");
    assert.equal(c.conflicts.length, 1);
  });

  it("numbers that only look different are the same value", () => {
    const r = merged(mergeSettings('{"a": 1}', '{"a": 1.0}', '{"a": 1e0}'));
    assert.equal(r.sameAsMine, true);
    assert.equal(r.sameAsTheirs, true);
  });
});

describe("sameJson", () => {
  it("ignores key order, not list order", () => {
    assert.ok(sameJson({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }));
    assert.ok(!sameJson([1, 2], [2, 1]));
    assert.ok(!sameJson({ a: undefined as unknown as Json }, {}));
    assert.ok(!sameJson(null, {}));
    assert.ok(!sameJson([], {}));
  });

  it("does not overflow on deep values", () => {
    let a: Json = 1;
    let b: Json = 1;
    for (let i = 0; i < 50_000; i++) {
      a = [a];
      b = [b];
    }
    assert.ok(sameJson(a, b));
  });
});

describe("Obsidian writes old settings back from memory before a reload", () => {
  it("a received value written back with its old value is put back, a real change stays", () => {
    const before = sample("app.json");
    // The laptop's change arrived: line numbers on.
    const applied = edit(before, { showLineNumber: true });
    // Before any reload the person turns on vim mode. Obsidian saves all it holds in memory:
    // vim mode on, and line numbers still off.
    const now = edit(before, { vimMode: true });
    const r = undoStaleWriteBack(before, applied, now);
    assert.equal(r.kind, "ok");
    if (r.kind !== "ok") return;
    assert.deepEqual(r.reverted, [["showLineNumber"]]);
    const value = JSON.parse(r.text) as JsonObject;
    assert.equal(value.showLineNumber, true);
    assert.equal(value.vimMode, true);
    // And only the real change is left to send.
    assert.deepEqual(changedKeys(applied, r.text), [["vimMode"]]);
  });

  it("a key the received change removed comes back from memory: it is removed again", () => {
    const before = write({ a: 1, b: 2 });
    const applied = write({ a: 1 });
    const r = undoStaleWriteBack(before, applied, write({ a: 1, b: 2 }));
    assert.equal(r.kind, "ok");
    if (r.kind !== "ok") return;
    assert.deepEqual(JSON.parse(r.text), { a: 1 });
  });

  it("nothing written back: the file is left byte for byte", () => {
    const before = sample("app.json");
    const applied = edit(before, { foldHeading: false });
    const now = edit(applied, { vimMode: true });
    assert.deepEqual(undoStaleWriteBack(before, applied, now), {
      kind: "ok",
      text: now,
      reverted: [],
    });
  });

  it("a key changed again to a third value is a real change", () => {
    const before = write({ theme: "obsidian" });
    const applied = write({ theme: "moonstone" });
    const r = undoStaleWriteBack(before, applied, write({ theme: "system" }));
    assert.equal(r.kind === "ok" && r.reverted.length, 0);
  });

  it("works one level deeper (types.json), and on a whole list file", () => {
    const rule = { nested: { types: {} } };
    const before = write({ types: { a: "text", b: "text" } });
    const applied = write({ types: { a: "number", b: "text" } });
    const now = write({ types: { a: "text", b: "text", c: "date" } });
    const r = undoStaleWriteBack(before, applied, now, rule);
    assert.equal(r.kind, "ok");
    if (r.kind !== "ok") return;
    assert.deepEqual(r.reverted, [["types", "a"]]);
    assert.deepEqual(JSON.parse(r.text), { types: { a: "number", b: "text", c: "date" } });
    const list = undoStaleWriteBack(write(["a"]), write(["a", "b"]), write(["a"]), {
      rootIsSet: true,
    });
    assert.equal(list.kind === "ok" && list.text, write(["a", "b"]));
  });

  it("keys of the device are never touched, and a broken file is refused", () => {
    const rule = { localKeys: ["scale"] };
    const r = undoStaleWriteBack(
      write({ scale: 1 }),
      write({ scale: 2 }),
      write({ scale: 1 }),
      rule,
    );
    assert.equal(r.kind === "ok" && r.reverted.length, 0);
    assert.deepEqual(undoStaleWriteBack("{}", "{}", ""), { kind: "bad" });
  });
});
