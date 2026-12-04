/** The archive a backup in one file is written as. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { readTar, TarDamagedError, TarWriter } from "#src/tar.js";
import { Workspace } from "./support/kit-subject.js";

const workspace = new Workspace();
after(() => workspace.end());

function newFile(): string {
  const folder = workspace.directory();
  mkdirSync(folder, { recursive: true });
  return path.join(folder, "archive.tar");
}

function contents(file: string): [string, number, string][] {
  const out: [string, number, string][] = [];
  readTar(file, (entry) => {
    const pieces: Buffer[] = [];
    entry.read((piece) => pieces.push(Buffer.from(piece)));
    out.push([entry.name, entry.size, Buffer.concat(pieces).toString("latin1")]);
  });
  return out;
}

test("what is written is read back: empty files, whole blocks, and names longer than a field", () => {
  const file = newFile();
  const long = `blobs/~${"ab".repeat(50)}/sha256/ab/cd/${"0123456789abcdef".repeat(4)}`;
  const files: [string, string][] = [
    ["empty", ""],
    ["db/one.sqlite", "x".repeat(512)],
    [long, "y".repeat(1300)],
    ["last", "z"],
  ];
  const tar = new TarWriter(file, 0);
  for (const [name, body] of files) {
    tar.add(name, body.length, (write) => {
      // In two pieces, as a large file comes.
      write(Buffer.from(body.slice(0, 7), "latin1"));
      write(Buffer.from(body.slice(7), "latin1"));
    });
  }
  tar.end();
  assert.equal(statSync(file).size % 512, 0);
  assert.equal(tar.bytes, statSync(file).size);
  assert.deepEqual(
    contents(file),
    files.map(([name, body]) => [name, body.length, body]),
  );
  // An entry nobody reads is passed over.
  const names: string[] = [];
  readTar(file, (entry) => names.push(entry.name));
  assert.deepEqual(
    names,
    files.map(([name]) => name),
  );
});

test("a file that is not as long as it was said to be is not archived", () => {
  const tar = new TarWriter(newFile(), 0);
  assert.throws(() => tar.add("short", 10, (write) => write(Buffer.alloc(9))), /shrank/);
  assert.throws(() => tar.add("long", 10, (write) => write(Buffer.alloc(11))), /grew/);
  assert.throws(() => tar.add("n".repeat(300), 0, () => {}), /too long for an archive/);
  tar.abandon();
});

test("an archive is never written over, and damage is told apart from an end", () => {
  const file = newFile();
  const tar = new TarWriter(file, 0);
  tar.add("one", 3, (write) => write(Buffer.from("one")));
  tar.end();
  assert.throws(() => new TarWriter(file, 0), /EEXIST/);

  const bytes = readFileSync(file);
  const damaged = (change: (copy: Buffer) => Buffer): void => {
    const other = newFile();
    writeFileSync(other, change(Buffer.from(bytes)));
    assert.throws(() => contents(other), TarDamagedError);
  };
  damaged((copy) => copy.subarray(0, 1024));
  damaged((copy) => copy.subarray(0, 700));
  damaged((copy) => {
    copy[0] = 0x58;
    return copy;
  });
  damaged((copy) => {
    copy[156] = 0x32;
    copy.write("0005530\0", 148, "latin1");
    return copy;
  });
  damaged(() => Buffer.from("this is no archive at all"));
});
