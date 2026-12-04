/** Finding files by a part of their name, in any case and script, compared with going through them all. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import type { VaultId } from "@obsidockd/protocol";
import { JournalDatabase } from "#src/database.js";
import { foldPath, PathIndex } from "#src/path-index.js";
import { prepareSchema } from "#src/schema.js";

const VAULT = "notes" as VaultId;

/** A journal with nothing but what the index reads. */
class Journal {
  readonly directory: string;
  readonly database: JournalDatabase;
  seq = 0;
  readonly live = new Map<string, string>();

  constructor(directory: string) {
    this.directory = directory;
    this.database = JournalDatabase.open(path.join(directory, "db", "j.sqlite"), prepareSchema);
    this.database.transaction((write) =>
      write.run("INSERT INTO vaults VALUES ('notes', 1, 0, 'g', 0, 0, 0, NULL)"),
    );
  }

  /** One commit that puts these files at these paths. */
  put(files: Readonly<Record<string, string>>, check = "c"): void {
    const seq = ++this.seq;
    this.database.transaction((write) => {
      let position = 0;
      for (const [file, at] of Object.entries(files)) {
        this.live.set(file, at);
        const revision = `r${seq}-${file}`;
        write.run(
          `INSERT INTO files VALUES ('notes', ?, ?, 'k', 'live', ?, ?, ?, NULL, NULL, NULL)
           ON CONFLICT DO UPDATE SET path = excluded.path, latest = excluded.latest`,
          file,
          at,
          revision,
          revision,
          revision,
        );
        write.run(
          `INSERT INTO revisions VALUES
             ('notes', ?, ?, ?, ?, 'h', 1, ?, 'k', 'live', 'o', '[]', '[]', 'device', 'current')`,
          revision,
          file,
          seq,
          seq,
          at,
        );
        write.run(
          "INSERT INTO entry_revisions VALUES ('notes', ?, ?, ?)",
          seq,
          position++,
          revision,
        );
      }
      write.run("INSERT INTO entries VALUES ('notes', ?, 'create', '{}', 0, 1, 1)", seq);
      write.run("INSERT INTO positions VALUES ('notes', ?, ?)", seq, `${check}${seq}`);
      write.run("UPDATE vaults SET head = ?, head_check = ?", seq, `${check}${seq}`);
    });
  }

  found(text: string): string[] {
    const folded = foldPath(text);
    return [...this.live]
      .filter(([, at]) => foldPath(at).includes(folded))
      .map(([file]) => file)
      .sort();
  }
}

function setUp(t: TestContext) {
  const directory = mkdtempSync(path.join(tmpdir(), "itsyncs-paths-"));
  mkdirSync(path.join(directory, "db"));
  const journal = new Journal(directory);
  let index = PathIndex.open(directory, journal.database.read);
  t.after(() => {
    index.close();
    journal.database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const follow = (): void => {
    for (let i = 0; i < 10_000; i++) if (index.followSome(VAULT)) return;
    throw new Error("the index never came to the head");
  };
  return {
    journal,
    index: () => index,
    follow,
    reopen: () => {
      index.close();
      index = PathIndex.open(directory, journal.database.read);
    },
    /** Every page of a search. */
    all: (text: string, limit = 7): string[] => {
      follow();
      const out: string[] = [];
      let after: { path: string; file: string } | null = null;
      for (;;) {
        const page = index.find(VAULT, text, after, limit);
        out.push(...page.map((row) => row.file));
        const last = page.at(-1);
        if (last === undefined || page.length < limit) break;
        after = { path: last.path, file: last.file };
      }
      return out;
    },
  };
}

test("letters are the same in any case, in any script, however they are written", (t) => {
  const { journal, all } = setUp(t);
  journal.put({
    a: "Café/Éclair.md",
    b: "STRASSE.md",
    c: "Straße.md",
    d: "ΟΔΟΣ οδός.md",
    e: "Привет.md",
    f: "café noir.md",
    g: "İstanbul.md",
    h: "ｆｕｌｌ.md",
    i: "100%_\"quoted\" 'x'.md",
    j: "日本語のノート.md",
    k: "😀 smile.md",
  });
  for (const [text, wanted] of [
    ["CAFÉ", ["a", "f"]],
    ["éclair", ["a"]],
    ["strasse", ["b", "c"]],
    ["STRASSE", ["b", "c"]],
    ["οδος", ["d"]],
    ["ПРИВЕТ", ["e"]],
    ["при", ["e"]],
    ["п", ["e"]],
    ["full", ["h"]],
    ['"quoted" \'x', ["i"]],
    ["100%_", ["i"]],
    ["%", ["i"]],
    ["日本語", ["j"]],
    ["ノ", ["j"]],
    ["😀 s", ["k"]],
    ["nothing like it", []],
    ["", [..."abcdefghijk"]],
  ] as const) {
    assert.deepEqual(all(text).sort(), [...wanted], text);
  }
});

test("a search does what going through all of them does, over random changes and restarts", (t) => {
  const { journal, all, reopen, index } = setUp(t);
  let state = 7;
  const random = (below: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
  const parts = ["Note", "ÄRGER", "straße", "αβγ", "日記", "x", "100%", "deep/"];
  const name = (): string =>
    Array.from({ length: 1 + random(4) }, () => parts[random(parts.length)]).join("") +
    `${random(50)}.md`;
  for (let round = 0; round < 60; round++) {
    const files: Record<string, string> = {};
    for (let i = 0; i <= random(6); i++) files[`f${random(80)}`] = name();
    journal.put(files);
    if (random(10) === 0) reopen();
    // Not at every change, so that several are taken in at once.
    if (random(3) !== 0) continue;
    for (const text of ["note", "ärg", "STRASSE", "ΑΒΓ", "日", "1", "md", "e/n", "", "zzz"]) {
      assert.deepEqual(all(text).sort(), journal.found(text), `${round} ${text}`);
    }
    index().followSome(VAULT);
  }
});

test("a whole vault is taken in step by step, and a crash in between loses nothing", (t) => {
  const { journal, all, reopen, index } = setUp(t);
  const files: Record<string, string> = {};
  for (let i = 0; i < 5_000; i++) files[`f${i}`] = `folder/File number ${i}.md`;
  journal.put(files);
  assert.equal(index().followSome(VAULT), false, "begun");
  assert.equal(index().followSome(VAULT), false, "some");
  reopen();
  assert.equal(index().followSome(VAULT), false, "begun again");
  journal.put({ f1: "moved while it ran.md", late: "Late.md" });
  assert.equal(all("number 4999").length, 1);
  assert.deepEqual(all("LATE"), ["late"]);
  assert.deepEqual(all("number 1.md"), []);
  assert.equal(all("FILE NUMBER", 200).length, 4_999);
});

test("another history under the same numbers is another index", (t) => {
  const { journal, all } = setUp(t);
  journal.put({ a: "one.md" });
  journal.put({ b: "two.md" });
  assert.deepEqual(all("two"), ["b"]);
  // As after a restore: the second commit never was, and another one took its number.
  journal.database.transaction((write) => {
    for (const table of ["entries", "positions", "entry_revisions", "revisions"]) {
      write.run(`DELETE FROM ${table} WHERE seq = 2`);
    }
    write.run("DELETE FROM files WHERE file = 'b'");
  });
  journal.live.delete("b");
  journal.seq = 1;
  journal.put({ c: "three.md" }, "other");
  assert.deepEqual(all("").sort(), ["a", "c"]);
  assert.deepEqual(all("two"), []);
});

test("an index that is damaged or of another version is made anew", (t) => {
  const { journal, all, index, reopen } = setUp(t);
  journal.put({ a: "one.md" });
  assert.deepEqual(all("ONE"), ["a"]);
  index().close();
  writeFileSync(path.join(journal.directory, "db", "paths.sqlite"), "no database at all, but long");
  reopen();
  assert.deepEqual(all("ONE"), ["a"]);
});
