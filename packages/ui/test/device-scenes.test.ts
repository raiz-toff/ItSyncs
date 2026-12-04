/** Every device component in every state: accessibility, contrast, words, and what it may ask for. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEVICE_ACTION_KINDS, h, textOf, toHtml, type VElement, walk } from "#src/index.js";
import {
  auditContrast,
  auditDialogs,
  auditFocus,
  auditMotion,
  auditRequests,
  auditStates,
  auditTree,
  deviceScenes,
  unknownClasses,
} from "#src/testing/index.js";
import { DEVICE_CSS, read } from "./helpers.js";

const scenes = deviceScenes();
const around = (theme: "light" | "dark"): VElement[] => [
  h("div", { class: `theme-${theme}` }),
  h("div", { class: "itsyncs-root" }),
];

/** Words of the spec the user never sees (DESIGN.md 3 rule 1), and words that only alarm. */
const FORBIDDEN =
  /\b(journal|cursor|epoch|lineage|nonce|reconcile|quarantine|placeholder|tombstone|revision|hash|manifest|replication|oops|please|sorry|failed)\b|!/i;

test("no two scenes share a name", () => {
  const names = scenes.map((s) => `${s.component}: ${s.state}`);
  assert.deepEqual(
    names.filter((n, i) => names.indexOf(n) !== i),
    [],
  );
});

describe("device scenes", () => {
  for (const { component, state, tree } of scenes) {
    test(`${component}: ${state}`, () => {
      assert.deepEqual(auditTree(tree), [], "keyboard, names and structure");
      assert.deepEqual(auditStates(tree), [], "state by icon and word");
      assert.deepEqual(auditDialogs(tree), [], "the safe choice has the first focus");
      for (const theme of ["light", "dark"] as const) {
        assert.deepEqual(auditContrast(tree, around(theme), DEVICE_CSS, theme), [], theme);
      }
      assert.deepEqual(unknownClasses(tree, DEVICE_CSS), [], "classes with no style");
      assert.deepEqual(auditRequests(toHtml(tree)), []);
      for (const { node } of walk(tree)) {
        if (node.action === null) continue;
        assert.ok(
          (DEVICE_ACTION_KINDS as readonly string[]).includes(node.action.kind),
          `${node.action.kind} is an action of the device`,
        );
      }
      // Codes stand under "Details" only. File names are the user's.
      const words: string[] = [];
      const visit = (node: VElement): void => {
        if (String(node.attrs.class).includes("itsyncs-details")) return;
        if (String(node.attrs.class).includes("itsyncs-path")) return;
        for (const child of node.children) {
          if (typeof child === "string") words.push(child);
          else visit(child);
        }
      };
      visit(tree);
      const text = words.join(" ").replace(/"[^"]*"/g, "");
      assert.doesNotMatch(text, FORBIDDEN);
      assert.ok(textOf(tree).length > 0);
    });
  }
});

test("the stylesheet: motion, focus, no other site, no value of the admin's", () => {
  const css = read("styles/device.css");
  assert.deepEqual(auditMotion(css), []);
  assert.deepEqual(auditFocus(css), []);
  assert.deepEqual(auditRequests(css), []);
  assert.doesNotMatch(css, /--ui-/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgb\(/i, "colours come from Obsidian's variables");
});

test("the audit itself finds each kind of mistake", () => {
  const bad = h(
    "div",
    {},
    h("button", {}, ""),
    h("input", { id: "x" }),
    h("svg", {}),
    h("h2", {}, "a"),
    h("h4", {}, "b"),
    { ...h("div", {}, "click"), action: { kind: "close" } },
    h("button", { type: "button", disabled: true, tabindex: 2 }, "off"),
    h("p", { id: "x", "aria-labelledby": "nowhere", style: "color:red" }),
    h("ul", {}, "loose"),
  );
  const found = auditTree(bad).join("\n");
  for (const part of [
    "used 2 times",
    "no type",
    "no name",
    "is not hidden",
    "skips a heading",
    "no native control",
    "leaves the tab order",
    "changes the tab order",
    "not there",
    "inline style",
    "more than items",
  ]) {
    assert.ok(found.includes(part), part);
  }
  const pale = ".a { color: #999999; background: #ffffff; }";
  assert.equal(auditContrast(h("p", { class: "a" }, "x"), [], pale, "light").length, 1);
  assert.equal(auditMotion(".a { transition: color 120ms; }").length, 2);
  assert.equal(auditFocus(".a:focus { outline: none; }").length, 2);
  assert.equal(auditRequests('@import "https://example.net/a.css";').length, 1);
  const risky = h("dialog", {}, h("button", { class: "danger", autofocus: true }, "Delete"));
  assert.equal(auditDialogs(risky).length, 1);
  assert.equal(auditStates(h("span", { class: "itsyncs-badge" }, "x")).length, 2);
});
