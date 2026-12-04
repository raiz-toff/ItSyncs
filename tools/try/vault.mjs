/**
 * Makes a test vault, or puts a newer plugin into one.
 *
 *   node dist/try/vault.mjs <folder> [--notes]
 *
 * The folder must be new, empty, or a test vault already. A folder with other notes is left alone.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugin");
const GUARD = "ITSYNCS-TEST-VAULT.md";
// The note's name before the product's rename (docs/RENAME.md). A vault marked by it is a test vault too.
const OLD_GUARD = "OBSIDOCKD-TEST-VAULT.md"; // rename-script: keep this line
const LINE = "I am a test vault";

function stop(words) {
  console.error(words);
  process.exit(1);
}

const [folder, option, ...more] = process.argv.slice(2);
if (folder === undefined || more.length > 0 || (option !== undefined && option !== "--notes")) {
  stop('Use:  node dist/try/vault.mjs "<folder of the vault>" [--notes]');
}
if (!existsSync(path.join(PLUGIN, "main.js"))) {
  stop("The plugin is not built yet. Run:  npm run try");
}
const vault = path.resolve(folder);
const there = existsSync(vault) ? readdirSync(vault) : [];
const says = (name) =>
  there.includes(name) && readFileSync(path.join(vault, name), "utf8").split(/\r?\n/)[0] === LINE;
const marked = says(GUARD) || says(OLD_GUARD);
if (there.length > 0 && !marked) {
  stop(`${vault} holds something and is no test vault, so it is left alone. Name a new folder.`);
}
const { id, name: pluginName } = JSON.parse(readFileSync(path.join(PLUGIN, "manifest.json"), "utf8"));
const hidden = path.join(vault, ".obsidian");
const target = path.join(hidden, "plugins", id);
mkdirSync(target, { recursive: true });
for (const name of ["main.js", "manifest.json", "styles.css"]) {
  copyFileSync(path.join(PLUGIN, name), path.join(target, name));
}
// A vault marked by the old note gets the new one too. The old note stays.
if (!there.includes(GUARD)) writeFileSync(path.join(vault, GUARD), `${LINE}\n`);
const list = path.join(hidden, "community-plugins.json");
const turnedOn = existsSync(list) ? readFileSync(list, "utf8").includes(`"${id}"`) : null;
if (turnedOn === null) writeFileSync(list, `${JSON.stringify([id], null, 2)}\n`);

if (option === "--notes" && !marked) {
  const write = (name, content) => {
    mkdirSync(path.dirname(path.join(vault, name)), { recursive: true });
    writeFileSync(path.join(vault, name), content);
  };
  const lines = ["# Welcome", "This is a note of a test vault.", "First line.", "Second line."];
  write("Welcome.md", `${[...lines, "Third line.", "![[Pictures/blue.png]]"].join("\n\n")}\n`);
  write("Shopping.md", "# Shopping\n\n- [ ] Bread\n- [ ] Milk\n");
  for (let i = 1; i <= 25; i++) write(`Many/Note ${i}.md`, `# Note ${i}\n\nText of note ${i}.\n`);
  write("Pictures/blue.png", bluePicture());
}
console.log(`${marked ? "The plugin is up to date in" : "Made the test vault"} ${vault}
In Obsidian: "Open folder as vault", choose this folder, then "Trust author and enable plugins".`);
if (turnedOn === false) {
  console.log(`Then turn on "${pluginName}" in Settings, Community plugins. Turn off any older version of it there.`);
}

/** A picture of one colour, 64 by 64. */
function bluePicture() {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4, "latin1");
    const end = Buffer.alloc(4);
    end.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0);
    return Buffer.concat([head, data, end]);
  };
  const size = Buffer.from([0, 0, 0, 64, 0, 0, 0, 64, 8, 2, 0, 0, 0]);
  const pixels = Array.from({ length: 64 }, () => [40, 90, 200]).flat();
  const row = Buffer.from([0, ...pixels]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", size),
    chunk("IDAT", deflateSync(Buffer.concat(Array(64).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
