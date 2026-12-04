/**
 * INV-11 and a clone's inherited save sent behind its inherited rename (decision AW, seed 1366). A
 * renamed file F to P and saved over it; D was cloned with the rename still queued. D sends the
 * rename and then the saved bytes, on the revision the rename made. A move changes no content, so the
 * edit is derived from the content the copied store bound F to.
 *
 * Still reported: the rename was another device's, an edit of F was committed beside it, or the
 * copied store bound F to other content.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const Q = path("archive/a.md");

interface Options {
  readonly mover?: DeviceId;
  readonly editedBetween?: boolean;
  readonly bound?: ContentHash;
}

function found(options: Options = {}): string[] {
  const w = new World();
  w.commit({ op: "O-RM", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordClonedStore(D, [{ fileId: F, path: P, baseHash: options.bound ?? C1 }]);
  w.ledger.recordClonedQueue(A, D, []);
  w.ledger.recordSeedFile({ device: D, path: P, contentHash: C2 });
  if (options.editedBetween) w.commit({ op: "O-RN", rev: "RN", kind: "edit", hash: C3, path: Q });
  w.ledger.recordOperationSent({
    device: options.mover ?? D,
    operationId: op("OM"),
    kind: "move",
    file: F,
    path: P,
    base: rev("RM"),
    contentHash: null,
  });
  const hash = options.editedBetween ? C3 : C1;
  w.commit({ op: "OM", rev: "R8", kind: "move", hash, path: P });
  w.ledger.recordVaultRead({ device: D, path: P, contentHash: C2 });
  const base = rev("R8");
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base,
    contentHash: C2,
  });
  w.commit({ op: "OE", rev: "R9", kind: "edit", hash: C2 });
  w.decide(D, "OE", "edit", "committed", { base, hash: C2, revisions: [rev("R9")] });
  w.acknowledge(D, "OE", "committed", rev("R9"), C2);
  return checkInv11(w.state, w.ledger)
    .filter((f) => f.message.includes("OE"))
    .map((f) => f.clause);
}

describe("INV-11: a clone's inherited save behind its own move of the file", () => {
  test("seed 1366: the change is derived from the content the copied store bound the file to", () => {
    assert.deepEqual(found(), []);
  });
});

describe("INV-11 near misses: the same edit stays reported", () => {
  test("another device moved the file", () => {
    assert.deepEqual(found({ mover: B }), ["unknown-derivation"]);
  });

  test("an edit of the file was committed since the copy", () => {
    assert.deepEqual(found({ editedBetween: true }), ["unknown-derivation"]);
  });

  test("the copied store bound the file to other content", () => {
    assert.deepEqual(found({ bound: C3 }), ["unknown-derivation"]);
  });
});
