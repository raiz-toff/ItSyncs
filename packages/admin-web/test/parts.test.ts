import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeServer } from "@obsidockd/ui-admin/testing";
import { scene } from "#demo/scenes.js";
import { decisionsOf } from "#src/lib/decide.js";
import { aroundChanges, lineDiff, nameDiff } from "#src/lib/diff.js";
import { hrefOf, parseRoute } from "#src/lib/route.js";

const back = (parts: readonly { kind: string; text: string }[], skip: string, by: string): string =>
  parts
    .filter((p) => p.kind !== skip)
    .map((p) => p.text)
    .join(by);

test("a difference gives both texts back, whatever they are", () => {
  let seed = 7;
  const next = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let i = 0; i < 300; i += 1) {
    const make = (): string => Array.from({ length: next(12) }, () => "abc"[next(3)]).join("\n");
    const [a, b] = [make(), make()];
    const parts = lineDiff(a, b);
    assert.equal(back(parts, "new", "\n"), a);
    assert.equal(back(parts, "gone", "\n"), b);
  }
});

test("a very long difference is still whole", () => {
  const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join("\n");
  const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join("\n");
  const parts = lineDiff(a, b);
  assert.equal(back(parts, "new", "\n"), a);
  assert.equal(back(parts, "gone", "\n"), b);
});

test("two names that differ in capitals show which letter", () => {
  assert.deepEqual(nameDiff("Note.md", "note.md"), [
    { kind: "gone", text: "N" },
    { kind: "new", text: "n" },
    { kind: "same", text: "ote.md" },
  ]);
});

test("lines that are the same are left out, and the gap is one line", () => {
  const same = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  const rows = aroundChanges(lineDiff([...same, "x"].join("\n"), [...same, "y"].join("\n")));
  assert.equal(rows.filter((r) => r === null).length, 1);
  assert.equal(rows.length, 1 + 3 + 2);
});

test("an address names a page and a thing, and one that can't be read names the first page", () => {
  for (const id of ["a/b", "ü %", "x#y", "1"]) {
    assert.deepEqual(parseRoute(hrefOf("history", id)), { page: "history", id });
  }
  for (const hash of ["", "#", "#/", "#/nothing", "#/__proto__", "#/toString"]) {
    assert.deepEqual(parseRoute(hash).page, "overview", hash);
  }
  assert.deepEqual(parseRoute("#/vaults/%E0%A4%A"), { page: "vaults", id: null });
});

test("what waits is counted in decisions, and files are a detail", () => {
  const server = scene("needs").snapshot.facts?.server ?? fakeServer();
  const w = decisionsOf(server);
  assert.deepEqual([w.total, w.deletes.length, w.disk.length], [3, 2, 1]);
  assert.deepEqual([w.files, w.diskFiles], [321, 24]);
  assert.equal(w.deletes[0]?.files.length, 320, "the largest is first");
  assert.equal(decisionsOf(fakeServer()).total, 0);
});
