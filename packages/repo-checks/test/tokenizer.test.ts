import assert from "node:assert/strict";
import { test } from "node:test";
import { forbiddenGlobals, importSpecifiers, parse } from "#src/scanner/rules.js";
import { identifiers, tokenize } from "#src/scanner/tokenizer.js";

const names = (src: string): string[] => identifiers(src).map((t) => t.value);

test("a forbidden word in a line comment, block comment or string is not an identifier", () => {
  const src = [
    "// Date process eval",
    "/* globalThis Buffer */",
    'const a = "Date.now() process";',
    "const b = 'require(\"fs\")';",
  ].join("\n");
  assert.deepEqual(names(src), ["const", "a", "const", "b"]);
});

test("template text is skipped, and template substitutions are scanned", () => {
  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: the strings are source text under test
  assert.deepEqual(names("const t = `Date process ${x} eval`;"), ["const", "t", "x"]);
  assert.deepEqual(names("const t = `a ${Date.now()} b`;"), ["const", "t", "Date", "now"]);
  assert.deepEqual(names("const t = `a ${`inner ${deep} text`} b ${after}`;"), [
    "const",
    "t",
    "deep",
    "after",
  ]);
  assert.deepEqual(names("const t = `${ { a: 1 }.a } ${x}`;"), ["const", "t", "a", "a", "x"]);
  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: the strings are source text under test
});

test("aliasing through a string does not hide a real use", () => {
  const src = 'const alias = "Date";\nconst now = new Date();\n';
  assert.deepEqual(
    names(src).filter((n) => n === "Date"),
    ["Date"],
  );
  const { sig } = parse('const k = "Date"; export const r = globalThis["Date"];');
  const findings = forbiddenGlobals(sig, ["Date"], "B10");
  assert.equal(findings.length, 1);
  assert.match(findings[0]?.reason ?? "", /globalThis/);
});

test("a string that merely names a global is not a use", () => {
  const { sig } = parse('const k = "Date"; const o = { x: "Date" };');
  assert.deepEqual(forbiddenGlobals(sig, ["Date"], "B10"), []);
});

test("strings keep their quote and contents, and escapes do not end them", () => {
  const t = tokenize(String.raw`const s = "a\"Date\"b"; const u = 'x';`).filter(
    (x) => x.kind === "string",
  );
  assert.deepEqual(
    t.map((x) => [x.value, x.quote]),
    [
      [String.raw`a\"Date\"b`, '"'],
      ["x", "'"],
    ],
  );
});

test("regular expressions are skipped, and division is not mistaken for one", () => {
  assert.deepEqual(names("const r = /Date|process/g; const q = a / b / c;"), [
    "const",
    "r",
    "const",
    "q",
    "a",
    "b",
    "c",
  ]);
  assert.deepEqual(names("const r = /[/]Date/.test(x);"), ["const", "r", "test", "x"]);
  assert.deepEqual(names("return /Date/.test(s);"), ["return", "test", "s"]);
});

test("comments are returned with their text and line, and lines are counted across constructs", () => {
  const toks = tokenize("a\n/* x\ny */\n// @ts-ignore\n`l1\nl2` b");
  const comments = toks.filter((t) => t.kind === "comment");
  assert.deepEqual(
    comments.map((c) => [c.value, c.line]),
    [
      ["/* x\ny */", 2],
      ["// @ts-ignore", 4],
    ],
  );
  assert.equal(toks.find((t) => t.value === "b")?.line, 6);
});

test("import specifiers are read from every import form", () => {
  const { sig } = parse(
    [
      'import a from "one";',
      'import "two";',
      'export * from "three";',
      'import type { T } from "four";',
      'const x = await import("five");',
      'const y = require("six");',
      'const z = "seven";',
      '// import "eight";',
    ].join("\n"),
  );
  assert.deepEqual(
    importSpecifiers(sig).map((s) => s.value),
    ["one", "two", "three", "four", "five", "six"],
  );
});

test("numbers, member access and optional chaining tokenize", () => {
  assert.deepEqual(names("a?.b.c(1.5e+3, 0xFF, 10n, .5)"), ["a", "b", "c"]);
});

test("an unterminated string or comment does not hang or throw", () => {
  assert.ok(tokenize('const a = "open').length > 0);
  assert.ok(tokenize("/* open").length > 0);
  assert.ok(tokenize("`open ${").length > 0);
});
