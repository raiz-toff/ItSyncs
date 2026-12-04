/**
 * FR-045, decisions I and M: a folder the user renames out of an excluded name is scanned, so the
 * files saved there under the rule are recorded as new files (the audit's X2, shown by
 * `audit-exclusion-folder-renamed-out.test.ts`). Near miss: a rename of a folder the rules never
 * touched asks for no scan.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceEffect } from "#src/index.js";
import { binding, fileId, path, Rig, rev } from "./harness.js";

const ARCHIVE = path("archive");
const F2 = fileId("F2");
const isList = (effect: DeviceEffect) => effect.kind === "vault-list";

/** Renames the folder and counts the vault listings the device asks for until it is idle. */
function listingsAfterRename(rig: Rig, from: string, to: string): number {
  rig.vault.userRenameFolder(path(from), path(to));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  let lists = 0;
  while (rig.run(isList) !== null) {
    lists += 1;
    rig.run((effect) => !isList(effect));
  }
  return lists;
}

test("FR-045: a folder with a bound file renamed out of an excluded name is scanned after its members are listed", () => {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [ARCHIVE] } } }, [
    binding({ fileId: F2, path: path("archive/c.md"), base: rev("R8") }),
  ]).ready();
  assert.equal(listingsAfterRename(rig, "archive", "shelf"), 2, "the members check and the scan");
});

test("near miss: a rename of a synced folder with a bound file asks for no scan", () => {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [ARCHIVE] } } }, [
    binding({ fileId: F2, path: path("work/c.md"), base: rev("R8") }),
  ]).ready();
  assert.equal(listingsAfterRename(rig, "work", "job"), 1, "the members check only");
  assert.equal(rig.state.work.scanDue, false);
});
