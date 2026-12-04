import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type Operation,
  type OperationId,
  type PullPage,
  type RevisionId,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { verifyPosition } from "#src/journal/positions.js";
import type { Device } from "./support/harness.js";
import { Harness } from "./support/harness.js";
import { editTransaction } from "./support/journal.js";
import { createOp, E1, opId, PORT, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);

interface Made {
  readonly file: FileId;
  readonly revision: RevisionId;
}

let nextOp = 1;

/** Operation IDs no other operation in these tests uses. */
function freshOp(): OperationId {
  const bytes = Buffer.alloc(16, 0xab);
  bytes.writeUInt16BE(nextOp++, 14);
  return bytes.toString("base64url") as OperationId;
}

function createMany(h: Harness, a: Device, count: number, prefix = "f"): Made[] {
  const hash = h.hold(text("same"));
  const ops = Array.from({ length: count }, (_, i) =>
    createOp(freshOp(), `${prefix}/${i}.md`, hash, 4),
  );
  return a
    .push(ops)
    .results.map((r) => ({ file: r.file as FileId, revision: r.revision?.revision as RevisionId }));
}

function folderMove(id: number, made: readonly Made[], to: string): Operation {
  return {
    operationId: opId(id),
    envelope: null,
    kind: "folder-move",
    members: made.map((m, i) => ({
      file: m.file,
      base: { revision: m.revision, epoch: E1 },
      toPath: `${to}/${i}.md` as VaultPath,
    })),
  };
}

test("FR-047: a page states its positions, entries in order, more, remaining, head and floor", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  createMany(h, a, 5);
  h.retention.startEpoch(VAULT, toSeq(0n));
  const first = b.pull(null, 2);
  assert.equal(first.entries.length, 2);
  assert.equal(first.more, true);
  assert.equal(first.remainingBeforePage, 5);
  assert.ok(first.entries[0] !== undefined && first.entries[1] !== undefined);
  assert.ok(first.entries[0].seq < first.entries[1].seq, "entries in increasing sequence order");
  assert.equal(first.end.seq, first.entries[1].seq);
  assert.equal(first.head.seq, h.store.loadBoot().vaults[0]?.head);
  assert.equal(first.floor, 0n);
  for (const at of [first.start, first.end, first.head]) {
    assert.ok(
      verifyPosition(PORT, { vault: VAULT, device: "device-b" }, at),
      "signed for B (FR-010)",
    );
  }
  const second = b.pull(null, 2);
  assert.equal(second.start.seq, first.end.seq);
  assert.equal(second.remainingBeforePage, 3);
  const third = b.pull(null, 2);
  assert.equal(third.entries.length, 1);
  assert.equal(third.more, false);
  assert.equal(third.remainingBeforePage, 1);
});

test("FR-115, N4: entries remaining is a count from the store, never a sequence subtraction", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  createMany(h, a, 1, "before");
  h.restart();
  createMany(h, a, 1, "after");
  const page = b.pull();
  assert.equal(page.entries.length, 2);
  const [one, two] = page.entries;
  assert.ok(one !== undefined && two !== undefined);
  assert.ok(two.seq - one.seq > 1n << 32n, "a restart gap lies between them");
  assert.equal(page.remainingBeforePage, 2);
});

test("FR-009: a pull sees only flushed entries", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const [made] = createMany(h, a, 1);
  b.pull();
  // An edit commits but its flush has not happened when the page is read.
  h.before("read-page", () => {
    const edit = editTransaction(h, made?.file as FileId, text("unflushed"));
    h.store.holdFlushes();
    h.store.beginCommit(edit);
  });
  const page = b.pull();
  assert.deepEqual(page.entries, [], "the unflushed entry is not visible");
  h.store.releaseFlushes();
  assert.deepEqual(
    b.pull().entries.map((e) => e.kind),
    ["edit"],
    "it appears once flushed",
  );
});

test("FR-054: a folder move across pages offers no cursor inside the entry", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const made = createMany(h, a, 5, "d");
  b.pullAll();
  const moved = a.push([folderMove(50, made, "e")]).results[0];
  assert.equal(moved?.outcome, "committed");
  const pages = b.pullAll(2);
  assert.equal(pages.length, 3);
  const [p1, p2, p3] = pages as [PullPage, PullPage, PullPage];
  const seq = moved?.position?.seq;
  for (const page of [p1, p2]) {
    assert.equal(page.end.seq, page.start.seq, "end equals start while members remain");
    assert.equal(page.continuation?.seq, seq);
    assert.equal(page.more, true);
    assert.equal(page.entries.length, 1);
  }
  assert.deepEqual(
    pages.map((p) => p.entries[0]?.members.length),
    [2, 2, 1],
  );
  assert.equal(p1.continuation?.memberOffset, 2);
  assert.equal(p2.continuation?.memberOffset, 4);
  assert.equal(p2.start.seq, p1.start.seq, "the continuation names the same cursor");
  assert.equal(p3.continuation, null);
  assert.equal(p3.end.seq, seq, "the cursor moves past the entry only on its last page");
  const members = pages.flatMap((p) => p.entries[0]?.members ?? []).map((m) => m.toPath);
  assert.deepEqual(members, ["e/0.md", "e/1.md", "e/2.md", "e/3.md", "e/4.md"]);
});

test("FR-054: a page stops before a folder move it would split, so whole entries come first", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const made = createMany(h, a, 3, "d");
  b.pullAll();
  const single = createMany(h, a, 1, "x");
  a.push([folderMove(60, made, "e")]);
  const first = b.pull(null, 2);
  assert.deepEqual(
    first.entries.map((e) => e.kind),
    ["create"],
  );
  assert.equal(first.entries[0]?.revisions[0]?.file, single[0]?.file);
  assert.equal(first.continuation, null);
  assert.equal(first.more, true);
  assert.equal(first.end.seq, first.entries[0]?.seq, "the cursor can move past the whole entry");
  const rest = b.pullAll(2);
  assert.deepEqual(
    rest.map((p) => p.entries[0]?.members.length),
    [2, 1],
  );
});

test("FR-054: a member offset that names no folder move is ignored, and the page starts at the cursor", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  createMany(h, a, 2);
  const page = b.pull(1, null);
  assert.equal(page.entries.length, 2);
  assert.equal(page.start.seq, 0n);
});

test("FR-055: there is no limit on entries; page size only divides the journal", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  createMany(h, a, 150);
  const pages = b.pullAll();
  assert.deepEqual(
    pages.map((p) => p.entries.length),
    [100, 50],
  );
  assert.equal(new Set(pages.flatMap((p) => p.entries.map((e) => e.seq))).size, 150);
});
