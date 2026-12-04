import assert from "node:assert/strict";
import { test } from "node:test";
import type { CanonicalKey } from "@obsidockd/protocol";
import type { LiveContent } from "#src/decide/create.js";
import { decideOffer, type OfferFacts, REMOVED_ON_SERVER } from "#src/decide/offer.js";
import type { File, Revision } from "#src/ports/index.js";
import { hash, Line, PATHS, path } from "./support/lines.js";

const H = hash(7);

function live(line: Line): LiveContent {
  return { file: line.file, contentHash: line.latest.contentHash };
}

/** A conflict copy made from `from`'s key, holding `content`. */
function copyOf(from: Line, at: string, content = H): LiveContent {
  const copy = new Line(at, content);
  const file: File = {
    ...copy.file,
    conflictCopyOf: { fileId: from.file.fileId, canonicalKey: from.file.canonicalKey },
  };
  return { file, contentHash: content };
}

function facts(at: string, overrides: Partial<OfferFacts> = {}): OfferFacts {
  return {
    path: path(at),
    content: H,
    fromQueuedOperation: false,
    liveFiles: [],
    copies: [],
    history: [],
    contentHeld: true,
    paths: PATHS,
    ...overrides,
  };
}

/** F at `notes/a.md`: R1 holds H, then R2 holds other content. */
function editedAway(): Line {
  return new Line("notes/a.md", H).edit(hash(3));
}

test("Table K row 1 (FR-069): a rejected path is path-rejected, before any later row", () => {
  const same = new Line("bad.md", H);
  const decision = decideOffer(facts("bad.md", { liveFiles: [live(same)] }));
  assert.deepEqual(decision, { row: 1, outcome: "path-rejected", reason: "scripted-rejection" });
  assert.equal(decideOffer(facts("../escape.md")).row, 1);
});

test("Table K row 1a (FR-069): a path outside the synced set is path-rejected, before row 2", () => {
  const same = new Line("excluded/a.md", H);
  assert.deepEqual(decideOffer(facts("excluded/a.md", { liveFiles: [live(same)] })), {
    row: "1a",
    outcome: "path-rejected",
    reason: "outside-synced-set",
  });
});

test("Table K row 2 (FR-069): a live file at K holding H is already-present, before rows 3 to 5", () => {
  const line = new Line("notes/a.md", hash(2)).edit(H);
  const child = new Line("notes/a.md/inner.md");
  const decision = decideOffer(
    facts("notes/a.md", {
      liveFiles: [live(line), live(child)],
      copies: [copyOf(line, "notes/a (copy).md")],
      history: [line.first, line.latest],
    }),
  );
  assert.deepEqual(decision, { row: 2, outcome: "already-present", existing: line.file });
});

test("Table K row 2 (FR-069): K matches under another spelling, even from a queued operation", () => {
  const line = new Line("Notes/A.md", H);
  assert.deepEqual(
    decideOffer(facts("notes/a.md", { liveFiles: [live(line)], fromQueuedOperation: true })),
    { row: 2, outcome: "already-present", existing: line.file },
  );
});

test("Table K row 3 (FR-069): a live copy made from K holding H is already-present naming it, before row 4", () => {
  const line = editedAway();
  const copy = copyOf(line, "notes/a (copy).md");
  assert.deepEqual(
    decideOffer(
      facts("notes/a.md", { liveFiles: [live(line)], copies: [copy], history: [line.first] }),
    ),
    { row: 3, outcome: "already-present", copy: copy.file, current: line.file },
  );
});

test("Table K row 3 (FR-069): only a live copy made from K and holding H counts", () => {
  const line = editedAway();
  const other = new Line("notes/b.md");
  const elsewhere = copyOf(other, "notes/b (copy).md");
  const different = copyOf(line, "notes/a (copy).md", hash(9));
  const gone = new Line("notes/a (old).md", H).delete();
  const deleted: LiveContent = {
    file: {
      ...gone.file,
      conflictCopyOf: { fileId: line.file.fileId, canonicalKey: line.file.canonicalKey },
    },
    contentHash: H,
  };
  const decision = decideOffer(
    facts("notes/a.md", { liveFiles: [live(line)], copies: [elsewhere, different, deleted] }),
  );
  assert.equal(decision.row, 5);
});

test("Table K row 3 (FR-069): no live file at K means no row 3, even with a matching copy", () => {
  const gone = new Line("notes/a.md", hash(3)).delete();
  const copy = copyOf(gone, "notes/a (copy).md");
  assert.equal(decideOffer(facts("notes/a.md", { copies: [copy] })).row, 7);
});

test("Table K row 4 (FR-069): a retained revision of the live file holding H is matched-history, before row 5", () => {
  const line = editedAway();
  const child = new Line("notes/a.md/inner.md");
  assert.deepEqual(
    decideOffer(
      facts("notes/a.md", { liveFiles: [live(line), live(child)], history: [line.first] }),
    ),
    { row: 4, outcome: "matched-history", current: line.file, matched: line.first },
  );
});

test("Table K row 4 (FR-069): a queued operation's offer, or a hash whose bytes are gone, is not matched", () => {
  const line = editedAway();
  const base = { liveFiles: [live(line)], history: [line.first] };
  assert.equal(decideOffer(facts("notes/a.md", { ...base, fromQueuedOperation: true })).row, 5);
  assert.equal(decideOffer(facts("notes/a.md", { ...base, contentHeld: false })).row, 5);
});

test("Table K row 4 (FR-069): only a revision of the live file at K that holds H counts", () => {
  const line = editedAway();
  const other = new Line("notes/a.md", H);
  assert.equal(
    decideOffer(facts("notes/a.md", { liveFiles: [live(line)], history: [other.first] })).row,
    5,
  );
  assert.equal(
    decideOffer(facts("notes/a.md", { liveFiles: [live(line)], history: [line.latest] })).row,
    5,
  );
});

test("Table K row 5 (FR-069): a live file at K holding other content gives a conflict copy", () => {
  const line = editedAway();
  assert.deepEqual(decideOffer(facts("notes/a.md", { liveFiles: [live(line)] })), {
    row: 5,
    outcome: "conflict-copy",
    original: line.file,
    nestedPaths: [],
  });
});

test("Table K row 5 (FR-069): a path nested with a live file's path gives a conflict copy, before row 6", () => {
  const parent = new Line("notes");
  const gone = new Line("notes/a.md", H).delete();
  assert.deepEqual(
    decideOffer(
      facts("notes/a.md", { liveFiles: [live(parent), live(gone)], history: [gone.first] }),
    ),
    { row: 5, outcome: "conflict-copy", original: null, nestedPaths: ["notes"] },
  );
  const child = new Line("a.md/inner.md");
  const decision = decideOffer(facts("a.md", { liveFiles: [live(child), live(child)] }));
  assert.deepEqual(decision, {
    row: 5,
    outcome: "conflict-copy",
    original: null,
    nestedPaths: ["a.md/inner.md"],
  });
});

test("Table K row 6 (FR-069): a retained revision once at K holding H, with no live file at K, is held-local", () => {
  const gone = new Line("Notes/A.md", H).edit(hash(3)).delete();
  const unrelated = new Line("other.md");
  assert.deepEqual(
    decideOffer(
      facts("notes/a.md", { liveFiles: [live(gone), live(unrelated)], history: [gone.first] }),
    ),
    { row: 6, outcome: "held-local", reason: REMOVED_ON_SERVER, matched: gone.first },
  );
});

test("Table K row 6 (FR-069): the delete revision at K naming H is held-local, when no live revision is retained", () => {
  const gone = new Line("notes/a.md", H).delete();
  assert.equal(gone.latest.state, "deleted");
  assert.deepEqual(decideOffer(facts("notes/a.md", { history: [gone.latest] })), {
    row: 6,
    outcome: "held-local",
    reason: REMOVED_ON_SERVER,
    matched: gone.latest,
  });
  assert.equal(
    decideOffer(facts("notes/a.md", { history: [gone.latest], content: hash(4) })).row,
    7,
  );
  assert.equal(decideOffer(facts("notes/b.md", { history: [gone.latest] })).row, 7);
});

test("Table K row 4 (FR-069): a delete revision of the live file at K is no history match", () => {
  const line = new Line("notes/a.md", H).edit(hash(3));
  const deleted: Revision = { ...line.first, state: "deleted" };
  const decision = decideOffer(
    facts("notes/a.md", { liveFiles: [live(line)], history: [deleted] }),
  );
  assert.equal(decision.row, 5);
});

test("Table K row 6 (FR-069): a queued operation's offer, a hash whose bytes are gone, or another key, is committed", () => {
  const gone = new Line("notes/a.md", H).delete();
  const base = { history: [gone.first] };
  assert.equal(decideOffer(facts("notes/a.md", { ...base, fromQueuedOperation: true })).row, 7);
  assert.equal(decideOffer(facts("notes/a.md", { ...base, contentHeld: false })).row, 7);
  assert.equal(decideOffer(facts("notes/b.md", base)).row, 7);
  const elsewhere: Revision = { ...gone.first, canonicalKey: "notes/b.md" as CanonicalKey };
  const other = new Line("notes/a.md", hash(4)).delete();
  assert.equal(decideOffer(facts("notes/a.md", { history: [elsewhere, other.first] })).row, 7);
});

test("Table K row 7 (FR-069): otherwise the offer is committed as a new file", () => {
  assert.deepEqual(decideOffer(facts("notes/new.md")), { row: 7, outcome: "committed" });
  const unrelated = new Line("notes/b.md", H);
  assert.equal(decideOffer(facts("notes/a.md", { liveFiles: [live(unrelated)] })).row, 7);
});
