/**
 * FR-049, rule 5, FR-045 (seed 5499): the device holds a file in a folder the rules exclude when a
 * newer revision of it arrives, such as an owner's restore. Rule 5 keeps the local file and records
 * an exclusion for the revision instead of fetching it. The user then renames the file to a synced
 * path. The rename ended the record and nothing asked for the revision, so the device kept the
 * content it held before and the server kept the restored content. The file now fetches the
 * server's current revision.
 *
 * Near misses: a file renamed to another excluded path stays recorded and fetches nothing, and a
 * file renamed out with no record for it fetches nothing either.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LocalExclusion } from "@obsidockd/protocol";
import { binding, C1, fileId, hashOf, path, Rig, rev } from "./harness.js";

const F2 = fileId("F2");
const INSIDE = path("archive/c.md");
const TO = path("work/c.md");
const RECORD: LocalExclusion = { fileId: F2, path: INSIDE, kind: "excluded" };

function deliver(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  while (rig.run((effect) => effect.kind === "vault-read") !== null) {
    rig.run((effect) => effect.kind !== "vault-read");
  }
}

function holding(record: boolean): Rig {
  const rig = Rig.synced(
    { capabilities: { rules: { excludedFolders: [path("archive"), path("old")] } } },
    [binding({ fileId: F2, path: INSIDE, base: rev("R8"), baseHash: hashOf(C1) })],
  );
  if (record) rig.store.commit({ putExclusions: [RECORD] });
  return rig.ready();
}

test("seed 5499: a file renamed out of an excluded folder fetches the revision rule 5 did not", () => {
  const rig = holding(true);
  rig.vault.userRename(INSIDE, TO);
  deliver(rig);
  assert.equal(rig.bindingOf(F2)?.path, TO);
  assert.equal(rig.bindingOf(F2)?.needsCurrent, true);
  assert.deepEqual(rig.state.store?.exclusions, []);
});

test("near miss: renamed to another excluded path, the file stays recorded as excluded and nothing is fetched", () => {
  const rig = holding(true);
  const OLD = path("old/c.md");
  rig.vault.userRename(INSIDE, OLD);
  deliver(rig);
  assert.notEqual(rig.bindingOf(F2)?.needsCurrent, true);
  assert.equal(rig.state.store?.exclusions.length, 1, "the file stays recorded as excluded");
});

test("near miss: a file renamed out with no record fetches nothing", () => {
  const rig = holding(false);
  rig.vault.userRename(INSIDE, TO);
  deliver(rig);
  assert.equal(rig.bindingOf(F2)?.path, TO);
  assert.equal(rig.bindingOf(F2)?.needsCurrent, false);
});
