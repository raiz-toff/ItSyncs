/** Long lists, changing a page in place, and shortcuts. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Action,
  DEVICE_ACTION_KINDS,
  h,
  listView,
  live,
  nextRow,
  PANEL_SHORTCUTS,
  SEQUENCE_MS,
  ShortcutReader,
  shortcutsView,
  toHtml,
  type VElement,
  WINDOW_FIRST,
  WINDOW_FROM,
  WINDOW_OVERSCAN,
  windowRange,
  withAction,
  withTransition,
} from "#src/index.js";
import { type FakeElement, fakePage } from "./fake-dom.js";

const at = (top: number, count = 5000) => windowRange({ top, height: 400, rowHeight: 40, count });

// Windows

test("a window holds what is in view and a few rows around it, from the top to the end", () => {
  assert.deepEqual(at(0), { start: 0, end: 11 + WINDOW_OVERSCAN });
  const middle = at(100_000);
  assert.ok(middle.start <= 2500 - WINDOW_OVERSCAN && middle.end >= 2511);
  assert.equal(at(5000 * 40).end, 5000);
  assert.equal(at(1e9).end, 5000, "scrolled too far");
  assert.equal(at(-50).start, 0, "pulled past the top");
  assert.deepEqual(at(0, 3), { start: 0, end: 3 });
  assert.deepEqual(at(0, 0), { start: 0, end: 0 });
  for (let top = 0; top <= 200_000; top += 777) {
    const { start, end } = at(top);
    assert.ok(end - start <= 11 + 2 * WINDOW_OVERSCAN, "never more than a page of rows");
    const first = Math.min(Math.floor(top / 40), 5000 - 10);
    assert.ok(start <= first && end >= Math.min(5000, first + 10), `all in view at ${top}`);
  }
  assert.equal(windowRange({ top: 0, height: 0, rowHeight: 0, count: 90 }).end, WINDOW_FIRST);
});

const row = (i: number): VElement => h("li", {}, `Row ${i}`);

test("a short list is whole; a long one says how many there are and can be scrolled by keyboard", () => {
  assert.equal(listView("Files", WINDOW_FROM, row).children.length, WINDOW_FROM);
  const long = listView("Files", 5000, row);
  assert.equal(long.attrs.tabindex, 0);
  assert.equal(long.attrs["aria-label"], "Files");
  const [list] = long.children as VElement[];
  assert.equal(list?.children.length, WINDOW_FIRST);
  assert.equal(list?.rows?.count, 5000);
  const last = list?.rows?.row(4999);
  assert.deepEqual([last?.attrs["aria-posinset"], last?.attrs["aria-setsize"]], [5000, 5000]);
  assert.ok(toHtml(long).length < 5000, "no thousands of rows in the tree");
});

function longList(count = 5000) {
  const page = fakePage();
  let label = "Row";
  const tree = (n = count): VElement =>
    h(
      "section",
      {},
      listView("Files", n, (i) => h("li", {}, h("button", { type: "button" }, `${label} ${i}`))),
    );
  const view = live(page.doc, tree(), { onAction: () => {}, frame: page.frame });
  const root = view.node as FakeElement;
  const scroller = root.children[0] as FakeElement;
  const list = scroller.children[0] as FakeElement;
  page.next();
  const scroll = (top: number): void => {
    scroller.scrollTop = top;
    scroller.fire("scroll");
    page.next();
  };
  return { page, view, tree, scroller, list, scroll, relabel: (next: string) => (label = next) };
}

test("scrolling 5,000 rows keeps some 30 in the page, each at its place", () => {
  const { list, scroll, page } = longList();
  assert.equal(list.styles.height, "200000px");
  let most = 0;
  for (let top = 0; top <= 199_600; top += 1000) {
    scroll(top);
    most = Math.max(most, list.children.length);
  }
  assert.ok(most <= 30, `${most} rows`);
  scroll(199_600);
  const last = list.children.find((li) => li.attrs["data-index"] === "4999");
  assert.equal(last?.text(), "Row 4999");
  assert.equal(last?.styles.transform, `translateY(${4999 * 40}px)`);
  // Many scroll events in one frame draw once.
  scroll(0);
  for (let i = 0; i < 9; i += 1) list.parentNode?.fire("scroll");
  assert.equal(page.next(), 1);
});

test("the row with the focus is never taken away", () => {
  const { list, scroll } = longList();
  const third = list.children[2] as FakeElement;
  list.fire("focusin", { target: { closest: () => ({ getAttribute: () => "2" }) } });
  scroll(100_000);
  assert.ok(list.children.includes(third));
  list.fire("focusout");
  scroll(120_000);
  assert.ok(!list.children.includes(third));
});

test("a long list that changes keeps its rows and loses those that are gone", () => {
  const { view, tree, list, page, relabel } = longList();
  const first = list.children[0];
  relabel("File");
  view.update(tree());
  assert.equal(list.children[0], first);
  assert.equal(first?.text(), "File 0");
  view.update(tree(50));
  page.next();
  assert.equal(list.styles.height, "2000px");
  assert.ok(list.children.every((li) => Number(li.attrs["data-index"]) < 50));
});

test("nothing is drawn while a closed part hides the list, and nothing after it is gone", () => {
  const page = fakePage();
  const view = live(page.doc, h("div", {}, listView("Files", 100, row)), {
    onAction: () => {},
    frame: page.frame,
  });
  const list = (view.node as FakeElement).find("ul")[0] as FakeElement;
  for (const li of list.children) li.offsetHeight = 0;
  page.next();
  assert.equal(list.styles.height, undefined);
  list.parentNode?.fire("scroll");
  view.stop();
  page.next();
  assert.equal(list.styles.height, undefined);
});

// Changing in place

function page(tree: VElement) {
  const { doc, frame } = fakePage();
  const asked: Action[] = [];
  const view = live(doc, tree, { onAction: (action) => asked.push(action), frame });
  return { view, root: view.node as FakeElement, asked };
}

const keyed = (...names: string[]): VElement =>
  h(
    "ul",
    {},
    names.map((name) => h("li", { "data-key": name }, name)),
  );

test("a change keeps the nodes it can, in any order", () => {
  const { view, root } = page(keyed("a", "b", "c", "d"));
  for (const order of ["dcba", "ab", "xayb", "", "cab", "abcdef", "fedcba"]) {
    view.update(keyed(...order));
    assert.equal(root.children.map((li) => li.text()).join(""), order);
  }
  const before = [...root.children];
  view.update(keyed(..."abcdef"));
  assert.deepEqual(new Set(root.children), new Set(before), "the same nodes, moved");
});

test("a new state comes as a new node, and the region that announces it stays", () => {
  const tree = (kind: string): VElement =>
    h("div", {}, h("div", { role: "status" }, h("p", { "data-key": kind }, kind)));
  const { view, root } = page(tree("offline"));
  const region = root.children[0] as FakeElement;
  const word = region.children[0];
  view.update(tree("synced"));
  assert.equal(root.children[0], region);
  assert.notEqual(region.children[0], word);
  assert.equal(region.text(), "synced");
});

test("an action is the newest one, and one that is off does nothing", () => {
  const tree = (target: string, off: boolean): VElement =>
    withAction(h("button", { type: "button", "aria-disabled": off ? "true" : null }, "Go"), {
      kind: "open-file",
      target,
    });
  const { view, root, asked } = page(tree("a", false));
  root.fire("click");
  view.update(tree("b", false));
  root.fire("click");
  view.update(tree("b", true));
  root.fire("click");
  assert.deepEqual(
    asked.map((a) => a.target),
    ["a", "b"],
  );
});

test("a box ticked by the page is ticked, whatever the person did before; a part they opened stays", () => {
  const tree = (checked: boolean, text: string): VElement =>
    h(
      "div",
      {},
      h("input", { type: "checkbox", checked }),
      h("details", {}, h("summary", {}, text)),
    );
  const { view, root } = page(tree(false, "One"));
  const [box, part] = root.children as [FakeElement, FakeElement];
  box.checked = true;
  part.attrs.open = "";
  view.update(tree(true, "Two"));
  assert.equal(box.checked, true);
  view.update(tree(false, "Two"));
  assert.equal(box.checked, false);
  assert.equal(part.attrs.open, "");
  assert.equal(part.text(), "Two");
});

test("names stay text, and an attribute that goes is gone", () => {
  const { view, root } = page(h("p", { title: "<b>", class: "a" }, "<img>"));
  assert.equal(root.children[0]?.data, "<img>");
  view.update(h("p", { class: "a" }, "<i>"));
  assert.equal(root.children[0]?.data, "<i>");
  assert.deepEqual(root.attrs, { class: "a" });
  assert.throws(() => view.update(h("div")));
});

test("with less motion, or without view transitions, a change is made at once", () => {
  const ran: string[] = [];
  const host = {
    startViewTransition: (update: () => void): void => {
      ran.push("moved");
      update();
    },
  };
  withTransition(host, true, () => ran.push("at once"));
  withTransition({}, false, () => ran.push("at once"));
  withTransition(host, false, () => ran.push("done"));
  assert.deepEqual(ran, ["at once", "at once", "moved", "done"]);
});

// Shortcuts

const press = (key: string, over: object = {}) => ({ key, timeStamp: 0, ...over });

test("a shortcut is one key or two, and never works in a field or with a held key", () => {
  const reader = new ShortcutReader([
    { keys: "j", label: "Next", action: { kind: "next-row" } },
    { keys: "g d", label: "Devices", action: { kind: "go-devices" } },
  ]);
  assert.equal(reader.read(press("j"))?.kind, "next-row");
  assert.equal(reader.read(press("g")), null);
  assert.equal(reader.read(press("d", { timeStamp: SEQUENCE_MS }))?.kind, "go-devices");
  assert.equal(reader.read(press("g")), null);
  assert.equal(reader.read(press("d", { timeStamp: SEQUENCE_MS + 1 })), null, "too late");
  assert.equal(reader.read(press("d")), null, "only after its first key");
  for (const held of ["ctrlKey", "metaKey", "altKey"]) {
    assert.equal(reader.read(press("j", { [held]: true })), null);
  }
  assert.equal(reader.read(press("j", { target: { tagName: "INPUT", type: "text" } })), null);
  assert.equal(reader.read(press("j", { target: { isContentEditable: true } })), null);
  assert.equal(
    reader.read(press("j", { target: { tagName: "INPUT", type: "checkbox" } }))?.kind,
    "next-row",
  );
});

test("no shortcut of the panel removes, decides or disconnects, and each is an action of the device", () => {
  for (const { action } of PANEL_SHORTCUTS) {
    assert.ok((DEVICE_ACTION_KINDS as readonly string[]).includes(action.kind), action.kind);
    assert.doesNotMatch(action.kind, /remove|delete|disconnect|choose|use-|keep|restore/);
  }
  const keys = PANEL_SHORTCUTS.map((s) => s.keys);
  assert.equal(new Set(keys).size, keys.length);
});

test("the list of shortcuts names each key and can turn them off", () => {
  const html = toHtml(shortcutsView(PANEL_SHORTCUTS, true));
  assert.match(html, /Sync now/);
  assert.match(html, /<kbd[^>]*>Down<\/kbd>/);
  assert.match(html, /data-action="toggle-shortcuts"/);
});

test("moving between lines stops at both ends", () => {
  assert.equal(nextRow(-1, 1, 3), 0);
  assert.equal(nextRow(-1, -1, 3), 2);
  assert.equal(nextRow(2, 1, 3), 2);
  assert.equal(nextRow(0, -1, 3), 0);
  assert.equal(nextRow(-1, 1, 0), null);
});
