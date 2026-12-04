/** The structure rules, over every scene of the device. What needs a real page is measured there. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CLOSING_EVERY_MS,
  ClosingMoment,
  type ClosingWorld,
  confirmDialog,
  conflictModel,
  diffLines,
  heldDeleteDialog,
  heldDeletePromptModel,
  isElement,
  itemMenu,
  nativeSettings,
  needsYouModel,
  onePrimary,
  PANEL_SHORTCUTS,
  pairingDialog,
  pairingModel,
  pairLines,
  panelMenu,
  panelModel,
  panelView,
  removeAllCopiesModel,
  settingsModel,
  shortcutsDialog,
  statusDialog,
  statusModel,
  textOf,
  type VElement,
  walk,
  workWaits,
} from "#src/index.js";
import {
  auditGrid,
  auditOldBrowsers,
  auditScope,
  conflictFacts,
  deviceScenes,
  fakeBlocked,
  fakeFacts,
  fakeHeld,
  fakeMissing,
  fakeStatus,
  itemFacts,
  pairingFacts,
  stateScenes,
  statusFacts,
} from "#src/testing/index.js";
import { read } from "./helpers.js";

const CSS = read("styles/device.css");
const scenes = deviceScenes();
const classes = (node: VElement): string[] => String(node.attrs.class ?? "").split(" ");
const has = (node: VElement, name: string): boolean => classes(node).includes(name);
const nodes = (root: VElement): VElement[] => [...walk(root)].map((w) => w.node);

/** One name for the test of one rule on one screen. The report's table is made from these. */
function rule(n: number, name: string, check: (tree: VElement, title: string) => void): void {
  describe(`rule ${n}: ${name}`, () => {
    const screens = new Map<string, { tree: VElement; title: string }[]>();
    for (const { component, state, tree } of scenes) {
      screens.set(component, [
        ...(screens.get(component) ?? []),
        { tree, title: `${component}: ${state}` },
      ]);
    }
    for (const [screen, list] of screens) {
      test(screen, () => {
        for (const { tree, title } of list) check(tree, title);
      });
    }
  });
}

test("rule 1: a grid of 4 px, and five steps of space", () => {
  const steps = [1, 2, 3, 4, 6].map((n) => `--size-4-${n}`);
  assert.deepEqual(auditGrid(CSS, steps), []);
  assert.doesNotMatch(CSS, /--size-2-|--size-4-(5|8|12|16)/);
});

rule(2, "one action column", (tree, title) => {
  for (const list of nodes(tree).filter((n) => has(n, "itsyncs-rows"))) {
    for (const act of nodes(list).filter((n) => has(n, "itsyncs-item-act"))) {
      const buttons = nodes(act).filter((n) => n.tag === "button");
      assert.equal(buttons.length, 1, title);
      assert.ok(has(buttons[0] as VElement, "itsyncs-btn-row"), `${title}: one width`);
    }
  }
  for (const row of nodes(tree).filter((n) => has(n, "setting-item-control"))) {
    const controls = row.children.filter(isElement);
    const inDialog = nodes(tree).some((n) => n.tag === "dialog" && nodes(n).includes(row));
    assert.ok(inDialog || controls.length <= 1, `${title}: one control to a row`);
  }
});

test("rule 2: the column has one width, and its buttons fill it", () => {
  assert.match(
    CSS,
    /\.itsyncs-item \{[^}]*grid-template-columns: minmax\(0, 1fr\) var\(--itsyncs-act\)/,
  );
  assert.match(CSS, /\.itsyncs-btn-row \{[^}]*width: 100%/);
  assert.match(CSS, /\n\.itsyncs-row-button \{\s*width: 112px;\s*\}/);
});

rule(3, "three levels, never deeper", (tree, title) => {
  for (const { node, ancestors } of walk(tree)) {
    if (node.tag !== "details") continue;
    const outer = ancestors.filter((a) => a.tag === "details");
    // A list that is closed at first is the second level. What opens in it is the third.
    assert.ok(outer.length <= 1, title);
    const [list] = outer;
    if (list !== undefined) {
      const isList = has(list, "itsyncs-closed") || list.attrs.class === undefined;
      assert.ok(isList, `${title}: ${classes(list)}`);
    }
    for (const a of ancestors) {
      assert.ok(!has(a, "itsyncs-item-body") && !has(a, "itsyncs-more-body"), title);
    }
  }
});

rule(4, "at most one primary button", (tree, title) => {
  if (title.startsWith("Buttons")) return;
  assert.ok(nodes(tree).filter((n) => has(n, "mod-cta")).length <= 1, title);
});

rule(5, "what removes is never next to the safe one", (tree, title) => {
  if (title.startsWith("Buttons")) return;
  for (const node of nodes(tree)) {
    const buttons = node.children.filter((c): c is VElement => isElement(c) && c.tag === "button");
    const danger = buttons.filter((b) => has(b, "itsyncs-btn-danger") || has(b, "mod-warning"));
    if (danger.length === 0) continue;
    assert.equal(buttons.length, danger.length, `${title}: ${buttons.map(textOf).join(", ")}`);
  }
});

test("rule 5: rows and touch targets of at least 44 px", () => {
  const row = /--itsyncs-row: (\d+)px/g;
  for (const m of CSS.matchAll(row)) assert.ok(Number(m[1]) >= 44);
  for (const [, block] of CSS.matchAll(
    /(?:pointer: coarse\)|\.is-mobile) ?\{?\s*\.?itsyncs-root \{([^}]*)\}/g,
  )) {
    assert.match(block as string, /--itsyncs-control: 44px/);
  }
  assert.match(CSS, /\.is-mobile \.itsyncs-root \{\s*--itsyncs-control: 44px/);
});

test("rule 6: the lines of words have an end", () => {
  assert.match(CSS, /--itsyncs-line: 44ch/);
  for (const name of ["text", "reason", "help", "hero-reason", "item-sub", "empty"]) {
    const block = new RegExp(`\\.itsyncs-${name}[^{]*\\{[^}]*max-width: var\\(--itsyncs-line\\)`);
    assert.match(CSS, block, name);
  }
});

describe("rule 8: every state is drawn", () => {
  const states = [
    "first start",
    "empty",
    "loading",
    "offline",
    "full disk",
    "1 item",
    "1,000 items",
    "long names",
  ];
  for (const screen of ["panel", "settings"]) {
    test(screen, () => {
      const drawn = stateScenes().filter((s) => s.component === `Screen: ${screen}`);
      assert.deepEqual(
        drawn.map((s) => s.state),
        states,
      );
    });
  }
  test("activity and conflict: those that can be", () => {
    const of = (name: string): string[] =>
      stateScenes()
        .filter((s) => s.component === `Screen: ${name}`)
        .map((s) => s.state);
    assert.ok(
      ["empty", "1 item", "1,000 items", "long names"].every((s) => of("activity").includes(s)),
    );
    assert.ok(
      ["empty", "1 item", "1,000 items", "long names"].every((s) => of("conflict").includes(s)),
    );
  });
});

test("no state has thousands of nodes", () => {
  for (const { component, state, tree } of stateScenes()) {
    if (component === "Screen: conflict") continue;
    const most = component === "Screen: activity" ? 8000 : 2500;
    assert.ok(nodes(tree).length < most, `${component}: ${state} ${nodes(tree).length}`);
  }
});

test("onePrimary keeps the first", () => {
  const tree = panelView(panelModel(fakeFacts({ connected: false, status: null }), []));
  assert.equal(nodes(onePrimary(tree)).filter((n) => has(n, "mod-cta")).length, 1);
});

// Faults that were seen

test("a file says its folder, and a name that clashes says with which file", () => {
  const item = fakeBlocked("path-collision", "Daily/N.md");
  const facts = fakeFacts({
    status: fakeStatus("error", { nextStep: "resolve-blocked-items", blockedCount: 1 }),
    blocked: [item],
    host: {
      extras: {
        [JSON.stringify(["blocked", item.fileId, item.path])]: { collidesWith: "daily/n.md" },
      },
    },
  });
  const text = textOf(panelView(panelModel(facts, [])));
  assert.match(text, /N\.md in Daily/);
  assert.match(text, /Same name as n\.md in daily/);
});

test("What this means stands only where something is to explain; the rest is one step away", () => {
  for (const [state, facts] of statusFacts()) {
    const vm = statusModel(facts);
    const tree = panelView(panelModel(facts, []));
    const shown = /What this means/.test(textOf(tree));
    if (["synced", "syncing", "offline", "starting"].includes(vm.kind))
      assert.equal(shown, false, state);
    if (vm.tone === "stopped") assert.equal(shown, true, state);
    const all = JSON.stringify(statusDialog(vm).blocks);
    for (const part of [vm.what, vm.safe, vm.todo]) {
      assert.ok(all.includes(JSON.stringify(part).slice(1, -1)), state);
    }
  }
  assert.ok(panelMenu().some((i) => i.action.kind === "about-status"));
});

test("the tick is for synced; the loop is the mark of the header", () => {
  const tree = panelView(panelModel(fakeFacts(), []));
  const hero = nodes(tree).find((n) => has(n, "itsyncs-hero-mark")) as VElement;
  assert.deepEqual(
    nodes(hero)
      .filter((n) => n.tag === "svg")
      .map((n) => n.attrs["data-icon"]),
    ["circle-check"],
  );
  const head = nodes(tree).find((n) => has(n, "itsyncs-head")) as VElement;
  assert.equal(nodes(head).filter((n) => n.attrs["data-icon"] === "product-mark").length, 1);
});

test("a skipped folder is a row of its own with an undo; a row has one button", () => {
  const vm = nativeSettings(
    settingsModel(fakeFacts({ host: { skippedFolders: ["archive", "old"] } })),
  );
  const folders = vm.groups.find((g) => g.heading === "Folders");
  assert.deepEqual(
    folders?.rows.slice(1).map((r) => [r.name, r.buttons.map((b) => [b.short, b.action.kind])]),
    [
      ["archive", [["Undo", "remove-folder"]]],
      ["old", [["Undo", "remove-folder"]]],
    ],
  );
  for (const group of vm.groups)
    for (const row of group.rows) assert.ok(row.buttons.length <= 1, row.id);
});

test("settings are one screen of at most twelve rows, and Advanced is closed", () => {
  const vm = nativeSettings(settingsModel(fakeFacts()));
  assert.deepEqual(
    vm.groups.map((g) => [g.heading, g.closed]),
    [
      [null, false],
      ["Folders", false],
      ["Advanced", true],
    ],
  );
  assert.ok(vm.groups.flatMap((g) => g.rows).length <= 12);
  assert.ok(vm.groups.filter((g) => !g.closed).flatMap((g) => g.rows).length <= 6);
});

// Obsidian's own controls

test("every dialog has a way out that removes nothing, and the first focus is on it", () => {
  const prompt = heldDeletePromptModel([fakeMissing("a.md", "hold-1")]);
  const dialogs = [
    confirmDialog(removeAllCopiesModel(5)),
    ...(prompt === null ? [] : [heldDeleteDialog(prompt)]),
    ...pairingFacts().map(([, f]) => pairingDialog(pairingModel(f))),
    ...statusFacts().map(([, f]) => statusDialog(statusModel(f))),
    shortcutsDialog(PANEL_SHORTCUTS, true),
  ];
  for (const d of dialogs) {
    assert.ok(["close", "pair-cancel"].includes(d.dismiss.kind), d.id);
    assert.notEqual(d.buttons[d.focus]?.style, "danger", d.id);
    assert.ok(d.title !== "", d.id);
    assert.ok(d.buttons.filter((b) => b.style === "main").length <= 1, d.id);
  }
});

test("the menu of an item has the item's actions and no other", () => {
  for (const [, facts] of itemFacts()) {
    for (const item of needsYouModel(facts).items) {
      const menu = itemMenu(item);
      assert.deepEqual(
        menu.map((m) => m.action),
        item.buttons.map((b) => b.action),
      );
      for (const m of menu) assert.equal(m.danger, /remove/.test(m.action.kind));
    }
  }
});

test("a pairing dialog holds all the model says, in the same order", () => {
  for (const [state, facts] of pairingFacts()) {
    const vm = pairingModel(facts);
    const d = pairingDialog(vm);
    const kinds = d.blocks.map((b) => b.kind);
    assert.equal(kinds.filter((k) => k === "field").length, vm.fields.length, state);
    assert.equal(kinds.includes("problem"), vm.problem !== null, state);
    assert.equal(kinds.includes("toggle"), vm.understand !== null, state);
    assert.equal(kinds.includes("progress"), vm.progress !== null, state);
    assert.deepEqual(d.buttons, vm.buttons, state);
  }
});

test("nothing of ours names an element or a class of Obsidian, and there is no reset", () => {
  assert.deepEqual(auditScope(CSS, "itsyncs-root", [".itsyncs-row-button"]), []);
  assert.doesNotMatch(
    CSS,
    /\.(modal|setting-item|menu|notice|view-header|workspace|clickable-icon|checkbox-container|theme-(light|dark)|mod-cta)\b/,
  );
  // The only tags that are named are inside our own class, and margins go from our elements only.
  assert.doesNotMatch(CSS, /(^|\n)\s*(\*|body|html|button|input|p|ul|h[1-6])\s*[{,]/);
  assert.match(CSS, /\.itsyncs-root \[class\^="itsyncs-"\] \{\s*margin: 0;/);
  for (const name of ["modal", "setting-item"]) {
    assert.equal(auditScope(`.${name} { color: red; }`, "itsyncs-root").length, 1);
  }
  assert.equal(auditScope(".itsyncs-root-x .a { color: red; }", "itsyncs-root").length, 1);
});

test("the stylesheet runs in iOS 16.4 and in Obsidian 1.7", () => {
  assert.deepEqual(auditOldBrowsers(CSS), []);
  for (const bad of [
    ".a { text-wrap: balance; }",
    ".a { color: light-dark(#fff, #000); }",
    "@scope (.a) { .b { color: red; } }",
    "@starting-style { .a { opacity: 0; } }",
    ".a { &:hover { color: red; } }",
    ".a { view-transition-name: x; }",
    ".a { background: color-mix(in oklch, red 10%, transparent); }",
    ".a:popover-open { color: red; }",
  ]) {
    assert.equal(auditOldBrowsers(bad).length, 1, bad);
  }
  assert.deepEqual(
    auditOldBrowsers(".a:has(> .b) { inset-inline: 0; container-type: inline-size; }"),
    [],
  );
});

test("the two versions stand side by side, and no line of either is lost", () => {
  for (const [, facts] of conflictFacts()) {
    const vm = conflictModel(facts);
    if (vm.state !== "text") continue;
    const pairs = pairLines(vm.lines);
    const side = (name: "left" | "right"): string =>
      pairs.flatMap((p) => (p[name] === null ? [] : [p[name]])).join("\n");
    assert.equal(side("left"), facts.thisDevice?.text);
    assert.equal(side("right"), facts.server?.text);
  }
  assert.deepEqual(
    pairLines(diffLines("a\nb\nc", "a\nx\nc")).map((p) => [p.same, p.left, p.right]),
    [
      [true, "a", "a"],
      [false, "b", "x"],
      [true, "c", "c"],
    ],
  );
});

// The closing moment

const world = (over: Partial<ClosingWorld> = {}): ClosingWorld => ({
  nowMs: 0,
  typing: false,
  lessMotion: false,
  ...over,
});
const waiting = fakeFacts({ status: fakeStatus("syncing", { queueLength: 2 }) });
const synced = fakeFacts();

test("closing: once, when all that waited has been settled", () => {
  const moment = new ClosingMoment();
  assert.equal(moment.see(waiting, world()).moves, false);
  assert.equal(
    moment.see(fakeFacts({ status: fakeStatus("syncing", { queueLength: 1 }) }), world()).moves,
    false,
    "one of two is not all",
  );
  assert.equal(moment.see(fakeFacts({ status: fakeStatus("syncing") }), world()).moves, false);
  assert.equal(moment.see(synced, world({ nowMs: 1 })).moves, true);
  assert.equal(
    moment.see(synced, world({ nowMs: 99_999 })).moves,
    false,
    "drawn again, it stays still",
  );
});

test("closing: never while anything waits, whatever the state is called", () => {
  for (const [state, facts] of statusFacts()) {
    const moment = new ClosingMoment();
    moment.see(waiting, world());
    const settled = facts.status?.state === "synced";
    assert.equal(moment.see(facts, world()).moves, settled, state);
  }
  const lie = fakeFacts({ status: fakeStatus("synced", { queueLength: 1 }) });
  const moment = new ClosingMoment();
  assert.equal(moment.see(lie, world()).moves, false);
});

test("closing: not on start, nor after a check that found no work", () => {
  const moment = new ClosingMoment();
  assert.equal(moment.see(synced, world()).moves, false);
  assert.equal(moment.see(fakeFacts({ status: fakeStatus("syncing") }), world()).moves, false);
  assert.equal(moment.see(synced, world({ nowMs: 60_000 })).moves, false);
  const started = new ClosingMoment();
  started.see(fakeFacts({ status: fakeStatus("offline", { queueLength: 1 }) }), world());
  assert.equal(started.see(synced, world()).moves, true, "something waited at the start");
  assert.equal(workWaits(fakeFacts({ connected: false })), false);
});

test("closing: not twice within some seconds", () => {
  const moment = new ClosingMoment();
  const at = (nowMs: number): boolean => {
    moment.see(waiting, world({ nowMs }));
    return moment.see(synced, world({ nowMs })).moves;
  };
  assert.equal(at(0), true);
  assert.equal(at(CLOSING_EVERY_MS - 1), false);
  assert.equal(
    moment.see(synced, world({ nowMs: CLOSING_EVERY_MS * 9 })).moves,
    false,
    "nor later",
  );
  assert.equal(at(CLOSING_EVERY_MS), true);
});

test("closing: not while the person types, with less motion, or turned off; it does not come later", () => {
  const off = fakeFacts({ host: { closingAnimation: false } });
  for (const [facts, w] of [
    [synced, world({ typing: true })],
    [synced, world({ lessMotion: true })],
    [off, world()],
  ] as const) {
    const moment = new ClosingMoment();
    moment.see(waiting, world());
    assert.deepEqual(moment.see(facts, w), { moves: false, taps: false });
    assert.equal(moment.see(synced, world({ nowMs: 60_000 })).moves, false);
  }
});

test("closing: a tap on a phone only, and only with the movement", () => {
  const tapped = (platform: "mobile" | "desktop", over: Partial<ClosingWorld> = {}): boolean => {
    const moment = new ClosingMoment();
    moment.see(waiting, world());
    return moment.see(fakeFacts({ host: { platform } }), world(over)).taps;
  };
  assert.equal(tapped("mobile"), true);
  assert.equal(tapped("desktop"), false);
  assert.equal(tapped("mobile", { lessMotion: true }), false);
});

test("closing: the words and the icon carry the state without it", () => {
  const moved = panelView(panelModel(synced, [], { moves: true, taps: true }));
  const still = panelView(panelModel(synced, []));
  assert.equal(textOf(moved), textOf(still));
  const hero = (tree: VElement): VElement =>
    nodes(tree).find((n) => has(n, "itsyncs-hero-mark")) as VElement;
  for (const tree of [moved, still]) {
    assert.ok(nodes(hero(tree)).some((n) => n.attrs["data-icon"] === "circle-check"));
  }
  assert.equal(
    nodes(moved).filter((n) => has(n, "itsyncs-logo") && has(n, "is-joining")).length,
    2,
  );
  assert.equal(nodes(still).filter((n) => has(n, "is-joining")).length, 0);
  const ms = Number(/--itsyncs-join: (\d+)ms/.exec(CSS)?.[1]);
  assert.ok(ms > 0 && ms < 1000);
  assert.match(CSS, /prefers-reduced-motion: reduce[\s\S]*--itsyncs-join: 0ms/);
  assert.doesNotMatch(CSS, /itsyncs-join[^;{]*infinite/);
});

test("closing: one row under Advanced, on until the person turns it off", () => {
  const row = (on: boolean) =>
    nativeSettings(settingsModel(fakeFacts({ host: { closingAnimation: on } })))
      .groups.find((g) => g.heading === "Advanced")
      ?.rows.find((r) => r.name === "Closing animation");
  assert.deepEqual(row(true)?.toggle, { on: true, action: { kind: "set-closing" } });
  assert.equal(row(false)?.toggle?.on, false);
  assert.equal(fakeHeld("a.md").path, "a.md");
});
