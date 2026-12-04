/** Every component of the server's pages in every state, the stylesheet, and the preview page. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEVICE_ACTION_KINDS, h, toHtml, type VElement, walk } from "@obsidockd/ui";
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
} from "@obsidockd/ui/testing";
import { ADMIN_ACTION_KINDS } from "@obsidockd/ui-admin";
import { previewPage } from "../preview/build.js";
import { adminScenes } from "../preview/scenes.js";

const read = (specifier: string): string =>
  readFileSync(fileURLToPath(import.meta.resolve(specifier)), "utf8");

const TOKENS = read("@obsidockd/ui-admin/styles/tokens.css");
const ADMIN = read("@obsidockd/ui-admin/styles/admin.css");
const CSS = `${TOKENS}\n${ADMIN}`;
const scenes = adminScenes();
const AROUND: VElement[] = [h("html"), h("div", { class: "itsyncs-root" })];
const ACTIONS = new Set<string>([...ADMIN_ACTION_KINDS, ...DEVICE_ACTION_KINDS]);

const FORBIDDEN =
  /\b(journal|cursor|epoch|lineage|nonce|reconcile|quarantine|placeholder|tombstone|revision|hash|manifest|replication|oops|please|sorry|failed)\b|!/i;

/** The words of a tree outside "Details", paths and code, with names in quotes taken out. */
function words(tree: VElement): string {
  const out: string[] = [];
  const skip = ["itsyncs-details", "itsyncs-path", "itsyncs-code"];
  const visit = (node: VElement): void => {
    if (skip.includes(String(node.attrs.class)) && node.tag !== "a") return;
    for (const child of node.children) {
      if (typeof child === "string") out.push(child);
      else visit(child);
    }
  };
  visit(tree);
  return out.join(" ").replace(/"[^"]*"/g, "");
}

test("no two scenes share a name", () => {
  const names = scenes.map((s) => `${s.component}: ${s.state}`);
  assert.deepEqual(
    names.filter((n, i) => names.indexOf(n) !== i),
    [],
  );
});

describe("admin scenes", () => {
  for (const { component, state, tree } of scenes) {
    test(`${component}: ${state}`, () => {
      assert.deepEqual(auditTree(tree), [], "keyboard, names and structure");
      assert.deepEqual(auditStates(tree), [], "state by icon and word");
      assert.deepEqual(auditDialogs(tree), [], "the safe choice has the first focus");
      for (const theme of ["light", "dark"] as const) {
        assert.deepEqual(auditContrast(tree, AROUND, CSS, theme), [], theme);
      }
      assert.deepEqual(unknownClasses(tree, CSS), [], "classes with no style");
      assert.deepEqual(auditRequests(toHtml(tree)), []);
      for (const { node } of walk(tree)) {
        if (node.action !== null) assert.ok(ACTIONS.has(node.action.kind), node.action.kind);
      }
      assert.doesNotMatch(words(tree), FORBIDDEN);
    });
  }
});

test("the stylesheets: motion, focus and no other site", () => {
  assert.deepEqual(auditMotion(CSS), []);
  assert.deepEqual(auditFocus(CSS), []);
  assert.deepEqual(auditRequests(CSS), []);
});

test("the admin's colours come from the tokens, but for the QR code's black on white", () => {
  const hex = [...ADMIN.matchAll(/#[0-9a-f]{3,8}\b/gi)].map((m) => m[0].toLowerCase());
  assert.deepEqual(hex, ["#000000", "#ffffff"]);
});

test("the preview page: every scene in both themes, no request, no script, no repeated id", () => {
  const html = previewPage();
  for (const { component, state } of [...deviceScenes(), ...scenes]) {
    const title = `<h3>${`${component}: ${state}`.replaceAll('"', "&quot;")}</h3>`;
    assert.ok(html.includes(title), title);
  }
  const total = deviceScenes().length + scenes.length;
  assert.equal(html.split('data-theme="light">').length - 1, total);
  assert.equal(html.split('data-theme="dark">').length - 1, total);
  assert.doesNotMatch(html, /<script|<link|<iframe|<img|\ssrc=|@import|@font-face|url\(/i);
  assert.match(html, /default-src 'none'/);
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  // An address in a page is text or a link inside the page.
  for (const m of html.matchAll(/href="([^"]+)"/g)) assert.match(m[1] as string, /^#/);
});
