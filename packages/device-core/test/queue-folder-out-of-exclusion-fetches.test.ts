/**
 * FR-049 rule 5 (user-choices seed 580, as seed 5499 for a file's own move): a revision of a held file was not
 * fetched while its folder was excluded. The user renames the folder to one the device syncs, so the
 * server's current revision is fetched; the folder's members kept their old content for ever.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, C2, entry, F1, page, path, pos, Rig, rev, serveContents } from "./harness.js";

const OUT = path("todo");

function renamed(newer: boolean): Rig {
  const rig = Rig.synced().ready();
  rig.capabilities.setRules({ excludedFolders: [path("notes")] });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  const entries = newer ? [entry({ seq: 101, revision: "R2", path: A_MD, content: C2 })] : [];
  const end = pos(100 + entries.length);
  rig.input({ kind: "response", response: page(rig.counter(), entries, { start: pos(100), end }) });
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R2"), path: A_MD, content: C2 });
  rig.vault.userRenameFolder(path("notes"), OUT);
  rig.deliverEvents();
  return rig;
}

test("user-choices seed 580: a member with an excluded revision is marked to be fetched", () => {
  const rig = renamed(true);
  assert.equal(rig.bindingOf(F1)?.path, path("todo/a.md"));
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("near miss: with no newer revision nothing is fetched", () => {
  const rig = renamed(false);
  assert.equal(rig.bindingOf(F1)?.path, path("todo/a.md"));
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
});
