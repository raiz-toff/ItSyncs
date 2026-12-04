/**
 * Owner ruling of 2026-12-01 (FR-144, FR-050 rule 3): a member of a waiting folder-move group whose local file
 * holds work the user saved under the device's own rule. The group waited for that work for ever, or carried it
 * out of the folder with an earlier queued save. The member leaves the group; the work stays.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import {
  binding,
  C1,
  C3,
  fileId,
  hashOf,
  path,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const X = fileId("X");
const A1 = path("a/1.md");
const OUT = path("n/x.md");
const INSIDE = path("a/x.md");

function waiting(to: VaultPath, excluded: string[], local: string): Rig {
  const rig = new Rig({ capabilities: { rules: { excludedFolders: excluded.map(path) } } });
  rig.respondTransfer = serveContents(new Map([["MX", C1]]), {
    revision: rev("MX"),
    path: to,
    content: C1,
  });
  const pending = {
    base: rev("MX"),
    baseHash: hashOf(C1),
    heldContentSeq: seq(101),
    appliedSeq: seq(101),
    path: to,
    canonicalKey: to as never,
  };
  rig.seed([binding({ fileId: X, path: A1, appliedSeq: seq(101), pending })]);
  const step = {
    fileId: X,
    fromPath: A1,
    toPath: to,
    temporaryPath: null,
    expectedSource: hashOf(C1),
    expectedTarget: "absent" as const,
    memberIndex: 0,
    state: "pending" as const,
  };
  const group = { action: "group-move", started: false, awaitingCopy: false, waiting: true };
  rig.store.commit({ putIntents: [{ ...group, intentId: 1 as never, steps: [step] } as never] });
  rig.vault.seedFile(A1, text(local));
  rig.ready();
  for (let guard = 0; guard < 200 && rig.open !== null; guard++) {
    rig.run();
    rig.deliverEvents();
  }
  rig.answerPulls();
  return rig;
}

test("owner ruling: the member leaves the waiting group and the work stays in the excluded folder", () => {
  const rig = waiting(OUT, ["a"], C3);
  assert.deepEqual([rig.read(A1), rig.read(OUT)], [C3, C1]);
  assert.deepEqual([rig.snapshot().intents, rig.queue()], [[], []]);
  assert.equal(rig.bindingOf(X)?.path, OUT);
});

test("a target inside the excluded folder leaves it bound where the work lies (decision M)", () => {
  const rig = waiting(INSIDE, ["a"], C3);
  assert.deepEqual([rig.read(A1), rig.read(INSIDE)], [C3, null]);
  assert.deepEqual([rig.snapshot().intents, rig.queue()], [[], []]);
  assert.equal(rig.bindingOf(X)?.path, A1);
});

test("near miss: known content goes with its group, and a save in a synced folder is recorded first", () => {
  assert.deepEqual(
    [waiting(OUT, ["a"], C1).read(A1), waiting(OUT, ["a"], C1).read(OUT)],
    [null, C1],
  );
  const rig = waiting(OUT, [], C3);
  assert.equal(rig.queue()[0]?.contentHash, hashOf(C3));
});
