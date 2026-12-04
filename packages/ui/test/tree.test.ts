/** The tree, its two writers, and the numbers, sizes and times. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Action,
  baseName,
  bytes,
  type Clock,
  count,
  cutMiddle,
  dayText,
  exact,
  h,
  ICON_NAMES,
  icon,
  mount,
  plural,
  prefixIds,
  relative,
  relativeTime,
  textOf,
  toHtml,
  withAction,
} from "#src/index.js";

class FakeNode {
  readonly tag: string;
  readonly attrs: Record<string, string> = {};
  readonly listeners: Record<string, (event: unknown) => void> = {};
  readonly children: unknown[] = [];
  constructor(tag: string) {
    this.tag = tag;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners[type] = listener;
  }
  appendChild(child: never): unknown {
    this.children.push(child);
    return child;
  }
}

const fakeDocument = {
  createElement: (tag: string) => new FakeNode(tag),
  createElementNS: (namespace: string, tag: string) => new FakeNode(`${namespace} ${tag}`),
  createTextNode: (text: string) => text,
};

test("a file name never becomes markup", () => {
  const name = '<img src=x onerror="a()">&.md';
  assert.equal(
    toHtml(h("p", { title: name }, name)),
    '<p title="&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;.md">&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;.md</p>',
  );
  const node = mount(fakeDocument, h("p", {}, name), { onAction: () => {} }) as FakeNode;
  assert.deepEqual(node.children, [name]);
});

test("HTML: attributes that are off are left out, and an action is named", () => {
  const node = withAction(h("input", { id: "a", checked: true, disabled: false, title: null }), {
    kind: "go",
    target: "x",
  });
  assert.equal(toHtml(node), '<input id="a" checked data-action="go" data-target="x">');
});

test("DOM: a control runs its action, and one that is off does not", () => {
  const ran: Action[] = [];
  const options = { onAction: (action: Action) => ran.push(action) };
  const on = withAction(h("button", { type: "button" }, "Go"), { kind: "go" });
  const off = withAction(h("button", { "aria-disabled": "true" }, "Go"), { kind: "go" });
  const field = withAction(h("input", { type: "checkbox" }), { kind: "tick" });
  const root = mount(fakeDocument, h("div", {}, on, off, field, icon("link")), options) as FakeNode;
  const [a, b, c, svg] = root.children as FakeNode[];
  a?.listeners.click?.({});
  c?.listeners.change?.({});
  assert.deepEqual(Object.keys(b?.listeners ?? {}), []);
  assert.deepEqual(
    ran.map((r) => r.kind),
    ["go", "tick"],
  );
  assert.equal(svg?.tag, "http://www.w3.org/2000/svg svg");
  const [shape] = (svg?.children ?? []) as FakeNode[];
  assert.match(shape?.tag ?? "", /svg path$/);
});

test("ids and their references are prefixed together", () => {
  const tree = h(
    "div",
    {},
    h("label", { for: "a" }, "A"),
    h("input", { id: "a", "aria-describedby": "b c" }),
  );
  const out = toHtml(prefixIds(tree, "x-"));
  assert.match(out, /for="x-a"/);
  assert.match(out, /id="x-a" aria-describedby="x-b x-c"/);
});

test("text reads without empty parts", () => {
  assert.equal(textOf(h("p", {}, "a", null, "", [h("b", {}, "b"), null])), "a b");
});

test("every icon has shapes and is hidden from screen readers", () => {
  for (const name of ICON_NAMES) {
    const node = icon(name);
    assert.ok(node.children.length > 0, name);
    assert.equal(node.attrs["aria-hidden"], "true");
  }
});

test("numbers, sizes and sentences", () => {
  assert.equal(count(8312), "8,312");
  assert.equal(count(1234567), "1,234,567");
  assert.equal(plural(1, "{n} file", "{n} files"), "1 file");
  assert.equal(plural(0, "{n} file", "{n} files"), "0 files");
  assert.deepEqual([0, 1, 999, 4200, 200_000_000, 2_100_000_000].map(bytes), [
    "0 bytes",
    "1 byte",
    "999 bytes",
    "4.2 KB",
    "200 MB",
    "2.1 GB",
  ]);
  assert.equal(bytes(3e15), "3000 TB");
});

test("long names keep their start and their ending", () => {
  assert.equal(cutMiddle("short", 10), "short");
  assert.equal(cutMiddle("abcdefghij", 5), "ab…ij");
  assert.equal(baseName("a/b/c.md"), "c.md");
  assert.equal(baseName("c.md"), "c.md");
});

test("times: relative when recent, exact on hover, by the person's day", () => {
  const clock: Clock = { nowMs: Date.UTC(2026, 10, 29, 23, 30), offsetMinutes: 60 };
  const ago = (ms: number): string => relativeTime(clock.nowMs - ms, clock);
  assert.equal(ago(5_000), "less than a minute ago");
  assert.equal(ago(60_000), "1 minute ago");
  assert.equal(ago(3 * 3_600_000), "3 hours ago");
  assert.equal(ago(30 * 3_600_000), "2 days ago");
  assert.equal(ago(24 * 3_600_000), "yesterday");
  assert.equal(ago(40 * 86_400_000), "21 Oct 2026, 00:30");
  assert.equal(ago(-60_000), "30 Nov 2026, 00:31", "a time in the future is shown as it is");
  assert.equal(dayText(clock.nowMs, clock), "Today");
  assert.equal(dayText(clock.nowMs - 3_600_000, clock), "Yesterday");
  assert.deepEqual(relative(clock.nowMs - 60_000, clock), {
    iso: "2026-11-29T23:29:00.000Z",
    shown: "1 minute ago",
    exact: "30 Nov 2026, 00:29",
  });
  assert.equal(exact(clock.nowMs, clock).shown, "30 Nov 2026, 00:30");
});
