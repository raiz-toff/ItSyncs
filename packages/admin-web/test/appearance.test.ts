import assert from "node:assert/strict";
import { test } from "node:test";
import { attributesOf, DEFAULT_APPEARANCE, parseAppearance, shownSet } from "#src/appearance.js";

test("nothing kept, or something not known, is the default", () => {
  for (const text of [null, "", "{", "[]", "null", '"x"', "{}", '{"set":"x","mode":1,"text":95}']) {
    assert.deepEqual(parseAppearance(text), DEFAULT_APPEARANCE, String(text));
  }
});

test("what was kept is read, and one invalid field keeps the rest", () => {
  const a = parseAppearance('{"set":"cobalt-slate","mode":"dark","density":"tight","text":120}');
  assert.deepEqual(a, {
    set: "cobalt-slate",
    mode: "dark",
    density: "comfortable",
    text: 120,
    motion: "system",
  });
});

test("the person's theme wins, then the server's, then carbon-cyan", () => {
  assert.equal(shownSet(DEFAULT_APPEARANCE, null), "carbon-cyan");
  assert.equal(shownSet(DEFAULT_APPEARANCE, "obsidian-violet"), "obsidian-violet");
  assert.equal(shownSet(DEFAULT_APPEARANCE, "unknown-future-set"), "carbon-cyan");
  assert.equal(
    shownSet({ ...DEFAULT_APPEARANCE, set: "terminal-emerald" }, "obsidian-violet"),
    "terminal-emerald",
  );
});

test("light or dark is always resolved explicitly", () => {
  assert.equal(attributesOf(DEFAULT_APPEARANCE, null, true)["data-mode"], "dark");
  assert.equal(
    attributesOf({ ...DEFAULT_APPEARANCE, mode: "light" }, null, true)["data-mode"],
    "light",
  );
});
