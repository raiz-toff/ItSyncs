/**
 * FR-030 with decision AW (seed 2786 at 21 actions, device D; seed 2106). The user saves over a file
 * twice on A, and D is cloned from A while A's conflict copy of the first save is queued. D sends the
 * copy, adopts it, and so moves its inherited local file, which holds the second save, to the copy's
 * path. D then loses its store and offers the file where it lies. The inherited version is a save
 * that replaced the copied version on the source, so the offer carries the adopted copy.
 *
 * Still reported: the same with no clone record, when the save D inherited never replaced the version
 * the copy was made of, and when the copy was acknowledged to the source only.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const COPY = path("notes/a-copy.md");
const RG1 = rev("RG1");

interface Options {
  readonly clone?: boolean;
  /** The save D's inherited file holds was made over the one its queued copy carries. */
  readonly continues?: boolean;
  /** The device whose operation ended as the copy. */
  readonly copier?: DeviceId;
}

function save(w: World, hash: typeof C2, from: typeof C2): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function world({ clone = true, continues = true, copier = D }: Options = {}): World {
  const w = new World();
  const { ledger } = w;
  w.edit(B, "OB", "R2", C3, R1, C1);
  save(w, C2, C1);
  ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("O3"),
    contentHash: C2,
    target: { file: F },
  });
  const held = C4;
  // The source's machine writes the server's content over the save before the user saves again.
  if (!continues) ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  save(w, C4, continues ? C2 : C3);
  if (clone) {
    ledger.recordClonedStore(D, []);
    ledger.recordClonedQueue(A, D, [
      { operationId: op("O3"), kind: "edit", target: { kind: "file", file: F } },
    ]);
  }
  ledger.recordSeedFile({ device: D, path: P, contentHash: held });
  ledger.recordOperationSent({
    device: copier,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(copier, "O3", "conflict-copy", "conflict-copy", {
    base: R1,
    hash: C2,
    revisions: [RG1],
  });
  w.acknowledge(copier, "O3", "conflict-copy", RG1, C2);
  ledger.recordDelivery({ device: D, file: G, revision: RG1, path: COPY });
  ledger.recordLocalMove({ device: D, fromPath: P, toPath: COPY, contentHash: held });
  ledger.recordStoreDestroyed({
    device: D,
    localFiles: [{ path: COPY, contentHash: held }],
    storeHashes: [],
    serverDurableHashes: [],
  });
  ledger.recordReconcileStarted(D);
  ledger.recordVaultRead({ device: D, path: COPY, contentHash: held });
  ledger.recordOperationSent({
    device: D,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: COPY,
    base: null,
    contentHash: held,
    fromQueuedOperation: false,
  });
  return w;
}

const offer = (w: World) =>
  w.ledger.identity.findings.filter((f) => f.message.includes("OF")).map((f) => f.clause);

describe("FR-030: a clone's adopted copy offered where it lies", () => {
  test("the inherited save continues the version the source queued the copy of", () => {
    assert.deepEqual(offer(world()), []);
  });

  test("near miss: no clone record", () => {
    assert.deepEqual(offer(world({ clone: false })), ["G4:no-provenance"]);
  });

  test("near miss: the inherited save was made over other content", () => {
    assert.deepEqual(offer(world({ continues: false })), ["G4:no-provenance"]);
  });

  test("near miss: the copy was acknowledged to the source only", () => {
    assert.deepEqual(offer(world({ copier: A })), ["G4:no-provenance"]);
  });
});
