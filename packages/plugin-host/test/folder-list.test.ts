/** The app's folders, kept by the path index between the files a sync writes, and always right. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { NfcPathPolicy } from "#src/testing/index.js";
import type { IoEvent, VaultIo } from "#src/vault/io.js";
import { PathIndex } from "#src/vault/path-index.js";

function rig(folders: string[]) {
  let reads = 0;
  const io = {
    getFiles: () => [],
    getFile: () => null,
    getFolders: () => {
      reads++;
      return [...folders];
    },
  } as unknown as VaultIo;
  const index = new PathIndex(io, new NfcPathPolicy());
  return { index, folders, reads: () => reads };
}

const p = (path: string) => path as VaultPath;
const folderEvent = (kind: "create" | "delete", path: string): IoEvent => ({
  kind,
  path,
  folder: true,
  mtime: 0,
});
const fileEvent = (kind: "create" | "modify" | "delete", path: string): IoEvent => ({
  kind,
  path,
  folder: false,
  mtime: 0,
});

test("the folders are read once for many files written into them", () => {
  const { index, reads } = rig(["Notes", "Notes/Daily"]);
  for (let i = 0; i < 100; i++) {
    assert.equal(index.folders().raw(p("Notes/Daily")), "Notes/Daily");
    assert.equal(index.inListedFolder(`Notes/Daily/${i}.md`), true);
    index.note(fileEvent("create", `Notes/Daily/${i}.md`));
  }
  assert.equal(reads(), 1);
});

test("a folder the app makes or reports joins the list; another change reads it again", () => {
  const { index, folders, reads } = rig(["Notes"]);
  index.folders();
  folders.push("Made");
  index.folderMade("Made");
  assert.equal(index.folders().raw(p("Made")), "Made");
  folders.push("Seen");
  index.note(folderEvent("create", "Seen"));
  assert.equal(index.folders().raw(p("Seen")), "Seen");
  assert.equal(reads(), 1);
  folders.splice(folders.indexOf("Seen"), 1);
  index.note(folderEvent("delete", "Seen"));
  assert.equal(index.folders().raw(p("Seen")), undefined);
  assert.equal(reads(), 2);
});

test("a file in a folder the list does not hold makes the list be read again", () => {
  const { index, folders, reads } = rig(["Notes"]);
  index.folders();
  assert.equal(index.inListedFolder("Other/a.md"), false);
  folders.push("Other");
  index.note(fileEvent("create", "Other/a.md"));
  assert.equal(index.folders().raw(p("Other")), "Other");
  assert.equal(reads(), 2);
});

test("another spelling of a listed folder is a clash at once, and its own spelling is kept", () => {
  const { index, folders } = rig(["Notes"]);
  assert.deepEqual(index.folders().spelledAs(p("notes")), ["Notes"]);
  folders.push("PROJECTS");
  index.note(folderEvent("create", "PROJECTS"));
  assert.deepEqual(index.folders().spelledAs(p("Projects")), ["PROJECTS"]);
  // The decomposed spelling of a listed folder is another raw name for the same path: read again.
  const nfd = "Café";
  folders.push("Café", nfd);
  index.note(folderEvent("create", "Café"));
  index.note(folderEvent("create", nfd));
  assert.equal(index.folders().raw(p("Café")), "Café");
});

test("without a kept list nothing counts as listed, and hidden files never change the list", () => {
  const { index } = rig(["Notes"]);
  assert.equal(index.inListedFolder("Notes/a.md"), false);
  index.folders();
  assert.equal(index.inListedFolder(".sync-tmp/x"), true);
  assert.equal(index.inListedFolder("a.md"), true);
  assert.equal(index.inListedFolder("notes/a.md"), false);
});
