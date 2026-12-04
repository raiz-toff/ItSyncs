import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type MergeInput,
  type PathPolicy,
  type RevisionId,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  ASCII_PATH_VECTORS,
  type ConflictCopyPathSubject,
  createHarness,
  type MergePolicySubject,
  runConflictCopyPathConformance,
  runMergePolicyConformance,
  runPathPolicyConformance,
} from "@obsidockd/protocol/testing";
import {
  ConflictCopyPaths,
  hunksOf,
  mergeLines,
  NoteMerge,
  noteProblem,
  utf8Text,
  VaultPaths,
} from "#src/index.js";

const policy = new NoteMerge();
const bytes = utf8Encode;
const input = (base: string, device: string, server: string, path = "a.md"): MergeInput => ({
  path: path as VaultPath,
  base: bytes(base),
  device: bytes(device),
  server: bytes(server),
});
const merged = (base: string, device: string, server: string, path?: string): string => {
  const answer = policy.merge(input(base, device, server, path));
  return answer.kind === "merged" ? (utf8Text(answer.content) ?? "?") : `! ${answer.reason}`;
};

test("the kits of the ports", async () => {
  const good = input("1\n2\n3\n4\n5\n", "one\n2\n3\n4\n5\n", "1\n2\n3\n4\nfive\n");
  const subject = (): MergePolicySubject => ({
    policy,
    mergeable: [good],
    opaque: [{ ...good, path: "a.canvas" as VaultPath }],
    failing: [input("1\n", "2\n", "3\n")],
  });
  await runMergePolicyConformance(createHarness({ make: subject, reopen: subject }));
  const paths = (): PathPolicy => new VaultPaths();
  await runPathPolicyConformance(createHarness({ make: paths, reopen: paths }), ASCII_PATH_VECTORS);
  const copies = (): ConflictCopyPathSubject => ({
    policy: new ConflictCopyPaths(),
    paths: new VaultPaths(),
  });
  await runConflictCopyPathConformance(createHarness({ make: copies, reopen: copies }));
});

test("changes that are apart are merged", () => {
  assert.equal(merged("a\nb\nc\nd\n", "A\nb\nc\nd\n", "a\nb\nc\nD\n"), "A\nb\nc\nD\n");
  assert.equal(merged("a\nb\nc\n", "a\nb\nc\nnew\n", "top\na\nb\nc\n"), "top\na\nb\nc\nnew\n");
  assert.equal(merged("a\nb\nc\nd\n", "b\nc\nd\n", "a\nb\nc\nd\ne\n"), "b\nc\nd\ne\n");
  // Both made the same change.
  assert.equal(merged("a\nb\nc\nd\n", "a\nX\nc\nd\n", "a\nX\nc\nD\n"), "a\nX\nc\nD\n");
  assert.equal(merged("a\nb\nc\nd\ne\n", "a\nX\nc\nd\ne\n", "a\nX\nc\nd\nE\n"), "a\nX\nc\nd\nE\n");
  // Line endings stay as each line has them.
  assert.equal(merged("a\r\nb\r\nc\r\n", "A\r\nb\r\nc\r\n", "a\r\nb\r\nC\r\n"), "A\r\nb\r\nC\r\n");
});

test("changes that touch, and what is no note, are never merged", () => {
  for (const [base, device, server] of [
    ["a\nb\nc\n", "a\nX\nc\n", "a\nY\nc\n"],
    ["a\nb\n", "X\nb\n", "a\nY\n"],
    ["a\n", "a\nx\n", "a\ny\n"],
    ["", "x", "y"],
  ] as const) {
    assert.match(merged(base, device, server), /^!/, JSON.stringify([base, device, server]));
  }
  for (const path of ["a.canvas", "a.base", "a.json", "a.excalidraw.md", "a.png", "a"]) {
    assert.equal(
      merged("a\nb\nc\nd\n", "A\nb\nc\nd\n", "a\nb\nc\nD\n", path),
      "! opaque-file-type",
    );
  }
  const bad = policy.merge({ ...input("a", "b", "c"), device: Uint8Array.from([0xff, 0xfe]) });
  assert.deepEqual(bad, { kind: "conflict", reason: "not-mergeable-text" });
});

test("a merge that would break a note's structure keeps both", () => {
  const front = (keys: string, body: string): string => `---\n${keys}---\n${body}`;
  assert.equal(
    merged(
      front("a: 1\nb: 1\nc: 1\n", "t\n"),
      front("a: 2\nb: 1\nc: 1\n", "t\n"),
      front("a: 1\nb: 1\nc: 2\n", "t\n"),
    ),
    "! frontmatter-both",
  );
  assert.equal(
    merged(
      front("a: 1\n", "x\ny\nz\n"),
      front("a: 2\n", "x\ny\nz\n"),
      front("a: 1\n", "x\ny\nZ\n"),
    ),
    front("a: 2\n", "x\ny\nZ\n"),
  );
  // One opens a fence at the top, the other at the end.
  const fence = merged("a\nb\nc\nd\n", "```\na\nb\nc\nd\n", "a\nb\nc\nd\nD\n");
  assert.equal(fence, "! code-fence-open");
  const table = merged(
    "| a | b |\n| - | - |\n| 1 | 2 |\n\nend\n| 3 | 4 |\n",
    "| a |\n| - | - |\n| 1 | 2 |\n\nend\n| 3 | 4 |\n",
    "| a | b |\n| - | - |\n| 1 | 2 |\n\nend\n| 3 | 5 |\n",
  );
  assert.equal(table, "! table-broken");
});

test("the validator", () => {
  const says = (text: string): string | null => noteProblem(text.split("\n"));
  assert.equal(says("plain\n"), null);
  assert.equal(says("---\na: 1\n"), "frontmatter-open");
  assert.equal(says("---\na: 1\na: 2\n---\n"), "frontmatter-key-twice");
  assert.equal(says("---\ntags:\n  - a\n  - b\nb: x\n---\ntext"), null);
  assert.equal(says("a\n```js\nx\n"), "code-fence-open");
  assert.equal(says("````\n```\n````\n"), null);
  assert.equal(says("> ```\n> x\n> ```\n"), null);
  assert.equal(says("inline ``` x\n"), null);
  assert.equal(says("| a | b |\n|---|---|\n| [[x|y]] | 2 |\n"), null);
  assert.equal(says("| a | b |\n|---|---|\n| 1 | 2 | 3 |\n"), "table-broken");
  assert.equal(says("<<<<<<< HEAD\na\n"), "conflict-markers");
  assert.equal(
    policy.validate({ path: "a.png" as VaultPath, content: bytes("x") }).kind,
    "rejected",
  );
});

test("the difference of random texts gives the new text back, and a merge of one side is that side", () => {
  let state = 7;
  const next = (below: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % below;
  };
  const text = (): string[] => Array.from({ length: next(14) }, () => "abcd".charAt(next(4)));
  for (let round = 0; round < 5_000; round++) {
    const [a, b, c] = [text(), text(), text()];
    const hunks = hunksOf(a, b) ?? assert.fail();
    const out: string[] = [];
    let at = 0;
    for (const hunk of hunks) {
      out.push(...a.slice(at, hunk.from), ...b.slice(hunk.newFrom, hunk.newTo));
      at = hunk.to;
    }
    out.push(...a.slice(at));
    assert.deepEqual(out, b);
    assert.deepEqual(mergeLines(a, b, a), b);
    assert.deepEqual(mergeLines(a, a, b), b);
    const one = mergeLines(a, b, c);
    const other = mergeLines(a, c, b);
    assert.deepEqual(one, other, "the side does not matter");
  }
});

test("a conflict copy's name stays in the limits, and never leaves the vault", () => {
  const paths = new VaultPaths();
  const copies = new ConflictCopyPaths();
  const long = `${"ä".repeat(120)}.md`;
  for (let attempt = 0; attempt < 16; attempt++) {
    const copy = copies.candidate(`a/b/${long}` as VaultPath, "rev-1" as RevisionId, attempt);
    assert.deepEqual(paths.check(copy), { ok: true });
  }
});
