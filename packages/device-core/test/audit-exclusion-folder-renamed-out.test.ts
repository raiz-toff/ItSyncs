/**
 * AUDIT, expected to fail (selective sync, FR-045, FR-049, owner decisions I and M).
 *
 * A file the user saves under an excluded folder stays local (decision M) and is sent as a new file
 * once its path is inside the synced set again: when the rules include the folder
 * (`rescanIfWidened`, decision I), and when the user moves it back in (FR-045: "A file moved back
 * into the synced set is a new file ... the device sends a create for it").
 *
 * When the user renames the excluded folder itself, or a folder above it, to a name the rules do
 * not exclude, `recordRename` sends a folder move of the files it has bound there and nothing else.
 * It asks for a scan only when NO known file moved (`moved.length === 0`). With one bound file in
 * the folder, the files saved there under the rule are now at synced paths with no event, no scan
 * and no record: they are not sent until the next start, or the next change of rules.
 *
 * Nothing is lost and nothing wrong is sent. The files stay unsynced for as long as the device
 * runs, and the device shows nothing for them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { binding, C2, fileId, path, Rig, rev, text } from "./harness.js";

const ARCHIVE = path("archive");
const ARCHIVE_C = path("archive/c.md");
const ARCHIVE_NEW = path("archive/new.md");
const SHELF = path("shelf");
const F2 = fileId("F2");

function creates(rig: Rig): string[] {
  return rig
    .queue()
    .flatMap((item) =>
      item.kind === "create" && item.target.kind === "path" ? [item.target.path] : [],
    )
    .sort();
}

function membersMoved(rig: Rig): string[] {
  return rig
    .queue()
    .flatMap((item) => (item.target.kind === "members" ? item.target.members : []))
    .map((member) => member.toPath)
    .sort();
}

test("AUDIT FR-045, decisions I and M: a file saved under an excluded folder is sent as a new file once the user renames that folder to a synced name, also when the folder holds a bound file", () => {
  // F2 was synced at archive/c.md before the user excluded archive/.
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [ARCHIVE] } } }, [
    binding({ fileId: F2, path: ARCHIVE_C, base: rev("R8") }),
  ]).ready();
  rig.vault.userSave(ARCHIVE_NEW, text(C2));
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "a save under the rule stays local (decision M)");
  rig.vault.userRenameFolder(ARCHIVE, SHELF);
  rig.deliverEvents();
  assert.deepEqual(membersMoved(rig), ["shelf/c.md"], "the bound file's move is the user's");
  assert.deepEqual(
    creates(rig),
    ["shelf/new.md"],
    "shelf/new.md is inside the synced set now: it is the user's new file and is sent",
  );
});

test("AUDIT FR-045: the same when the user renames a folder above the excluded folder", () => {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [path("work/archive")] } } }, [
    binding({ fileId: F2, path: path("work/archive/c.md"), base: rev("R8") }),
  ]).ready();
  rig.vault.userSave(path("work/archive/new.md"), text(C2));
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), []);
  rig.vault.userRenameFolder(path("work"), path("job"));
  rig.deliverEvents();
  assert.deepEqual(membersMoved(rig), ["job/archive/c.md"]);
  assert.deepEqual(creates(rig), ["job/archive/new.md"]);
});

test("near miss (passes): with no bound file in the folder, the rename asks for a scan and the file is sent", () => {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [ARCHIVE] } } }).ready();
  rig.vault.userSave(ARCHIVE_NEW, text(C2));
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), []);
  rig.vault.userRenameFolder(ARCHIVE, SHELF);
  rig.deliverEvents();
  assert.deepEqual(creates(rig), ["shelf/new.md"]);
});

test("near miss (passes): the same file is sent when the rules include the folder again", () => {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [ARCHIVE] } } }, [
    binding({ fileId: F2, path: ARCHIVE_C, base: rev("R8") }),
  ]).ready();
  rig.vault.userSave(ARCHIVE_NEW, text(C2));
  rig.deliverEvents();
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  assert.deepEqual(creates(rig), ["archive/new.md"]);
});
