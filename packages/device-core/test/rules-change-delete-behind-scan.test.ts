/**
 * Data-model 3.10, FR-045 (user-choices seed 869): the user deletes a file in a synced folder and then
 * excludes the folder. A scan's event stands ahead of the delete, so the rules are read before it is
 * recorded; it is still the delete of a synced file and is sent. It had become a missing item.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { binding, C2, fileId, path, Rig, rev, text } from "./harness.js";

const OLD = path("archive/old.md");
const F3 = fileId("F3");

function receive(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

function setRules(rig: Rig, excluded: string[]): void {
  rig.capabilities.setRules({ excludedFolders: excluded.map(path) });
  rig.step({ kind: "selective-sync-changed" });
}

/** A folder is included, which starts a scan; the user deletes F3 and excludes archive/ meanwhile. */
function deletes(when: "before" | "after" | "between", excluded = "archive"): number {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [path("daily")] } } }, [
    binding({ fileId: F3, path: OLD, base: rev("R8") }),
  ]).ready();
  rig.vault.seedFile(path("daily/x.md"), text(C2));
  rig.vault.userSave(path("notes/busy.md"), text(C2));
  receive(rig);
  setRules(rig, []);
  if (when !== "after") rig.vault.userDelete(OLD);
  receive(rig);
  if (when === "between") setRules(rig, [excluded]);
  else {
    const open = rig.run((effect) => effect.kind === "vault-list");
    assert.equal(open?.kind, "vault-list", "the scan is starting");
    setRules(rig, [excluded]);
  }
  if (when === "after") rig.vault.userDelete(OLD);
  receive(rig);
  rig.run();
  return rig
    .queue()
    .filter((q) => q.kind === "delete" && q.target.kind === "file" && q.target.file === F3).length;
}

test("user-choices seed 869: a delete made before the folder was excluded is sent, behind a scan's event", () => {
  assert.equal(deletes("before"), 1);
});

test("near miss: one made after the folder was excluded is not", () => {
  assert.equal(deletes("after"), 0);
});

test("near miss: under rules the device never read, nothing says the folder was synced then", () => {
  assert.equal(deletes("between"), 0);
});

test("near miss: with another folder excluded it is sent as before", () => {
  assert.equal(deletes("before", "notes"), 1);
  assert.equal(deletes("after", "notes"), 1);
});
