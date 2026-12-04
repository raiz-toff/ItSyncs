/**
 * Two costs of the plugin host that grow with the vault, measured alone, before and after:
 *   - the path index of every listed file, made at each start and each listing of the vault
 *   - the app's folders, read for each file a sync writes (`#rawTarget` and `#blocked` of the adapter)
 *
 *   node tools/bench/host-bench.mjs [--files 10000,50000,200000]
 *
 * "Before" is the way the code worked until these were changed, written out here.
 */
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { PathIndex, vaultPathOf } from "@obsidockd/plugin-host";
import { VaultPaths } from "@obsidockd/sync-rules";
import { prng } from "./make-vault.mjs";

const { values } = parseArgs({ options: { files: { type: "string", default: "10000,50000,200000" } } });
const paths = new VaultPaths((p) => p.split("/").some((n) => n.startsWith(".")));
const WORDS = "note idea plan Übung Straße заметка 日記 会議 σημείωση".split(" ");

/** A vault as Obsidian's index holds it: files and folders, about forty files to a folder. */
function vaultOf(count) {
  const r = prng(7);
  const folders = [""];
  while (folders.length < count / 40) {
    const parent = r.pick(folders);
    const folder = `${parent === "" ? "" : `${parent}/`}${r.pick(WORDS)} ${folders.length}`;
    folders.push(folder);
  }
  const files = [];
  for (let i = 0; i < count; i++) {
    const where = r.pick(folders);
    files.push(`${where === "" ? "" : `${where}/`}${r.pick(WORDS)} ${r.pick(WORDS)} ${i}.md`);
  }
  const listed = new Set(folders.slice(1));
  const stat = { ctime: 0, mtime: 0, size: 100 };
  const io = {
    getFiles: () => files.map((p) => ({ path: p, stat })),
    getFile: (p) => ({ path: p, stat }),
    // As the plugin reads them in Obsidian: every loaded file and folder, the folders kept.
    getFolders: () => [...files, ...listed].filter((p) => listed.has(p)),
    subscribe: () => () => {},
  };
  return { io, files, folders: folders.slice(1) };
}

const time = (fn, times = 1) => {
  const began = performance.now();
  for (let i = 0; i < times; i++) fn(i);
  return (performance.now() - began) / times;
};

for (const count of values.files.split(",").map(Number)) {
  const { io, files } = vaultOf(count);
  const index = new PathIndex(io, paths);
  const first = time(() => index.refresh());
  const again = time(() => index.refresh(), 3);

  // Before: for each written file, the folders read twice, and each read searched in full.
  const sample = files.slice(0, 20).map((f) => vaultPathOf(f));
  const before = time((i) => {
    const path = sample[i % sample.length];
    const parent = path.slice(0, path.lastIndexOf("/"));
    const folders = io.getFolders().map(vaultPathOf);
    for (const ancestor of parent.split("/").map((_, n, all) => all.slice(0, n + 1).join("/"))) {
      folders.filter((f) => f !== null && paths.sameKey(f, ancestor));
    }
    io.getFolders().find((folder) => vaultPathOf(folder) === parent);
  }, 20);
  // After: the list is read once, and each write looks it up.
  index.forgetFolders();
  const build = time(() => index.folders());
  const after = time((i) => {
    const path = sample[i % sample.length];
    const parent = path.slice(0, path.lastIndexOf("/"));
    const folders = index.folders();
    for (const ancestor of parent.split("/").map((_, n, all) => all.slice(0, n + 1).join("/"))) {
      folders.spelledAs(ancestor);
    }
    folders.raw(parent);
  }, 2000);
  console.log(
    `${count} files: index of the vault ${first.toFixed(0)} ms the first time, ${again.toFixed(0)} ms after; ` +
      `folders for one written file ${before.toFixed(2)} ms before, ${after.toFixed(3)} ms after ` +
      `(${build.toFixed(0)} ms once after a folder changes); ` +
      `for a first download, where the vault grows from empty, about ${((before * count) / 2000).toFixed(0)} s before, ${((after * count) / 1000).toFixed(1)} s after`,
  );
}
