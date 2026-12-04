/**
 * Decisions AP and G together (seed 1016, recovery, 167 actions, device D): a device's conflict copy
 * of the user's version was acknowledged as file G, and the user had deleted the copied file before
 * that acknowledgement, so the device retargeted the delete it had queued to G (decision G). A
 * `device-clone` then copied that queue, and the clone sent the copied delete of G. It traces to the
 * user's delete on the source: the same queue item, naming the same file, by the conditions that
 * would accept it from the source.
 *
 * Still reported: no user delete, one made after the copy was acknowledged or after the clone, a
 * delete of another file, one the copied queue did not hold or held for another file, a second
 * delete for one user delete, and the same delete once the clone's store was destroyed.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, FileId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const COPY = path("notes/a-copy.md");
const RG1 = rev("RG1");

interface Options {
  /** When the user deleted the copied file on A. */
  readonly ask?: "behind" | "after-ack" | "after-clone" | "none";
  /** The file A's queued delete named when the queue was copied; null when it held none. */
  readonly queued?: FileId | null;
  /** The file D's delete names. */
  readonly sent?: FileId;
  readonly operation?: string;
  readonly destroyed?: boolean;
}

function deleteOf(w: World, device: DeviceId, id: string, target: FileId): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "delete",
    file: target,
    path: target === G ? COPY : P,
    base: target === G ? RG1 : rev("R2"),
    contentHash: null,
  });
}

/** A's C2 is copied as G; the user deletes it; D is cloned from A and sends the queued delete. */
function cloned(options: Options = {}): World {
  const { ask = "behind", queued = G, sent = G, operation = "OD", destroyed = false } = options;
  const w = new World();
  const userDelete = () => w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  if (ask === "behind") userDelete();
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  if (ask === "after-ack") userDelete();
  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(
    A,
    D,
    queued === null
      ? []
      : [{ operationId: op("OD"), kind: "delete", target: { kind: "file", file: queued } }],
  );
  if (ask === "after-clone") userDelete();
  if (destroyed) {
    w.ledger.recordStoreDestroyed({
      device: D,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
  }
  deleteOf(w, D, operation, sent);
  return w;
}

const deletes = (w: World) =>
  w.ledger.identity.findings.map((f) => f.clause).filter((c) => c === "G4:unrequested-delete");

describe("decisions AP and G: a clone's inherited delete of a conflict copy", () => {
  test("the queued delete the source had retargeted to the copy", () => {
    const w = cloned();
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  test("its commit is traced to the source's user delete (INV-3, INV-11)", () => {
    const w = cloned();
    w.commit({
      op: "OD",
      rev: "RG2",
      kind: "delete",
      hash: C2,
      file: G,
      path: COPY,
      state: "deleted",
    });
    w.decide(D, "OD", "delete", "committed", {
      base: RG1,
      file: G,
      path: COPY,
      revisions: [rev("RG2")],
    });
    assert.deepEqual(checkInv3(w.state, w.ledger), []);
    assert.deepEqual(
      checkInv11(w.state, w.ledger).filter((f) => f.message.includes("OD")),
      [],
    );
  });

  for (const [name, options] of [
    ["the user never deleted it", { ask: "none" }],
    ["the user deleted it once the copy was acknowledged", { ask: "after-ack" }],
    ["the user deleted it on the source only after the clone", { ask: "after-clone" }],
    ["the copied queue held no delete", { queued: null }],
    ["the copied delete named another file", { queued: F }],
    ["the delete is another operation than the copied one", { operation: "OE" }],
    ["the clone deletes another file than the copied delete named", { sent: F }],
    ["the clone's store was destroyed", { destroyed: true }],
  ] as [string, Options][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(deletes(cloned(options)), ["G4:unrequested-delete"]);
    });
  }

  test("still reported: one user delete explains one delete only", () => {
    const w = cloned();
    deleteOf(w, A, "OF", G);
    assert.deepEqual(deletes(w), ["G4:unrequested-delete"]);
  });
});
