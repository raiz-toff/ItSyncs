/**
 * Makes a test vault of a given size with a realistic mix, the same each time for the same seed.
 *
 *   node tools/bench/make-vault.mjs <folder> --files 10000 [--seed 1] [--scale 1]
 *
 * The mix: many small notes, some long ones, a few very long ones, images and PDFs up to tens of MB,
 * folders up to ten deep, long names and names in several scripts. `--scale` multiplies the size of
 * attachments only (0.1 makes a vault of the same shape that is quicker to copy around).
 * The folder must not exist yet, or must hold a vault this tool made.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const MARK = ".itsyncs-bench-vault";

/** A small fast PRNG (mulberry32), so a seed names one vault. */
export function prng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: (list) => list[Math.floor(next() * list.length)],
    /** Log-uniform between lo and hi: most values small, a few large. */
    logInt: (lo, hi) => Math.round(Math.exp(Math.log(lo) + next() * (Math.log(hi) - Math.log(lo)))),
  };
}

const WORDS = {
  latin: "note idea plan meeting project draft journal reading review garden recipe travel book".split(" "),
  german: "Übung Straße Größe Bücher Gespräch Äpfel Prüfung Märchen".split(" "),
  cyrillic: "заметка проект встреча идея книга план".split(" "),
  greek: "σημείωση έργο ιδέα βιβλίο".split(" "),
  cjk: "日記 会議 計画 読書 笔记 项目 회의 메모".split(" "),
  arabic: "ملاحظة مشروع فكرة".split(" "),
  hebrew: "רעיון פרויקט".split(" "),
  devanagari: "विचार परियोजना".split(" "),
  thai: "บันทึก โครงการ".split(" "),
  emoji: "🌱 📚 ✈️ 🧪".split(" "),
};
const SCRIPTS = Object.keys(WORDS);
const LOREM =
  "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ".repeat(
    4,
  );

/** One name part. Mostly plain, sometimes in another script, sometimes long. */
function namePart(r) {
  const script = r.next() < 0.7 ? "latin" : r.pick(SCRIPTS);
  const words = [];
  const count = r.next() < 0.03 ? r.int(8, 14) : r.int(1, 3);
  for (let i = 0; i < count; i++) words.push(r.pick(WORDS[script]));
  return words.join(" ");
}

/** The kinds of file, by share of the count, with their sizes. */
const KINDS = [
  { share: 0.84, ext: "md", min: 150, max: 6_000, text: true },
  { share: 0.09, ext: "md", min: 6_000, max: 120_000, text: true },
  { share: 0.01, ext: "md", min: 200_000, max: 2_000_000, text: true },
  { share: 0.03, ext: "png", min: 20_000, max: 5_000_000, text: false },
  { share: 0.015, ext: "jpg", min: 20_000, max: 3_000_000, text: false },
  { share: 0.004, ext: "pdf", min: 50_000, max: 30_000_000, text: false },
  { share: 0.011, ext: "canvas", min: 300, max: 20_000, text: true },
];

function kindOf(r) {
  let x = r.next();
  for (const kind of KINDS) {
    x -= kind.share;
    if (x < 0) return kind;
  }
  return KINDS[0];
}

function textBytes(r, size, title) {
  let text = `# ${title}\n\n`;
  while (text.length < size) {
    text += `${LOREM.slice(0, r.int(40, LOREM.length))}[[${namePart(r)}]] ${namePart(r)}\n\n`;
  }
  return Buffer.from(text.slice(0, size), "utf8");
}

/** Bytes that do not compress, like real images and PDFs. Quick: hashes of a counter. */
function binaryBytes(r, size) {
  const out = Buffer.allocUnsafe(size);
  const seed = Buffer.alloc(16);
  seed.writeUInt32LE(r.int(0, 0xffffffff), 0);
  seed.writeUInt32LE(r.int(0, 0xffffffff), 4);
  for (let at = 0, n = 0; at < size; at += 64, n++) {
    seed.writeUInt32LE(n, 8);
    const block = createHash("sha512").update(seed).digest();
    block.copy(out, at, 0, Math.min(64, size - at));
  }
  return out;
}

/** Folders: a tree of about one folder for every 40 files, up to ten deep. */
function makeFolders(r, files) {
  const folders = [""];
  const wanted = Math.max(3, Math.round(files / 40));
  while (folders.length < wanted) {
    const parent = r.pick(folders);
    const depth = parent === "" ? 0 : parent.split("/").length;
    if (depth >= 10) continue;
    const name = namePart(r).split(" ").slice(0, 3).join(" ") || "folder";
    const folder = parent === "" ? name : `${parent}/${name}`;
    if (folder.length <= 120 && !folders.includes(folder)) folders.push(folder);
  }
  return folders;
}

export function makeVault(folder, { files, seed = 1, scale = 1, log = () => {} }) {
  if (existsSync(folder) && readdirSync(folder).length > 0 && !existsSync(path.join(folder, MARK))) {
    throw new Error(`${folder} has files that this tool did not make`);
  }
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, MARK), `files=${files} seed=${seed} scale=${scale}\n`);
  const r = prng(seed);
  const folders = makeFolders(r, files);
  const made = new Set();
  let bytes = 0;
  const started = Date.now();
  for (let i = 0; i < files; i++) {
    const kind = kindOf(r);
    const where = r.pick(folders);
    // The plugin takes paths of up to 180 characters on Windows (plugin-host capabilities.ts), and
    // names are cut at whole words, never inside a letter, so each name is one a user could type.
    const room = Math.min(80, 175 - where.length - kind.ext.length - 2) - String(i).length - 1;
    let words = "";
    for (const word of namePart(r).split(" ")) {
      const next = words === "" ? word : `${words} ${word}`;
      if (next.length > room) break;
      words = next;
    }
    const name = words === "" ? `${i}` : `${words} ${i}`;
    const rel = where === "" ? `${name}.${kind.ext}` : `${where}/${name}.${kind.ext}`;
    if (made.has(rel.toLowerCase())) continue;
    made.add(rel.toLowerCase());
    const size = kind.text
      ? r.logInt(kind.min, kind.max)
      : Math.max(1_000, Math.round(r.logInt(kind.min, kind.max) * scale));
    const content = kind.text ? textBytes(r, size, name) : binaryBytes(r, size);
    const full = path.join(folder, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
    bytes += content.length;
    if ((i + 1) % 5000 === 0) log(`${i + 1} files, ${(bytes / 1e6).toFixed(0)} MB`);
  }
  return { files: made.size, folders: folders.length - 1, bytes, ms: Date.now() - started };
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("make-vault.mjs")) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      files: { type: "string" },
      seed: { type: "string", default: "1" },
      scale: { type: "string", default: "1" },
    },
  });
  const [folder] = positionals;
  if (folder === undefined || values.files === undefined) {
    console.error("Use: node tools/bench/make-vault.mjs <folder> --files <count> [--seed 1] [--scale 1]");
    process.exit(1);
  }
  const result = makeVault(path.resolve(folder), {
    files: Number(values.files),
    seed: Number(values.seed),
    scale: Number(values.scale),
    log: (line) => console.log(line),
  });
  console.log(JSON.stringify(result));
}
