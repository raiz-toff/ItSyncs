/**
 * Decision AP (2026-11-25), deliveries: a cloned device's vault and state are its source's at the
 * moment of the copy, so a delivery the server made to the source before the copy counts for the
 * clone, as the source's acknowledgements do (`cloneHolds`). Seeds 236 and 686: the clone writes
 * bytes the server delivered to its source before the copy; the ledger took the write for the
 * machine's own bytes, and the clone's later cold-start offer of them had no provenance.
 *
 * Still machine bytes: a delivery to the source after the copy, a device that is no clone, and a
 * write after the clone's store was destroyed, when only the clone's own deliveries count.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { A, B, C2, F, P, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const R2 = rev("R2");

interface Options {
  /** When A is delivered R2: before the copy, after it, or never. */
  readonly delivery?: "before" | "after" | "never";
  readonly clone?: boolean;
  /** The clone's store is destroyed after the copy, and the server serves it again. */
  readonly destroyed?: "lost" | "served-again";
  readonly writer?: DeviceId;
}

/** The origin the ledger gives a write of C2 at P. */
function originOfWrite(options: Options = {}): string | undefined {
  const w = new World();
  w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
  const delivery = options.delivery ?? "before";
  const deliver = (device: DeviceId): void =>
    w.ledger.recordDelivery({ device, file: F, revision: R2, path: P });
  if (delivery === "before") deliver(A);
  if (options.clone ?? true) {
    w.ledger.recordClonedStore(D, []);
    w.ledger.recordClonedQueue(A, D, []);
  }
  if (delivery === "after") deliver(A);
  if (options.destroyed !== undefined) {
    w.ledger.recordStoreDestroyed({
      device: D,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
    if (options.destroyed === "served-again") deliver(D);
  }
  const ref = w.ledger.recordLocalWrite({
    device: options.writer ?? D,
    path: P,
    contentHash: C2,
  });
  return w.ledger.identity.version(ref.version)?.origin;
}

describe("decision AP: a delivery to the source before the copy counts for the clone", () => {
  test("the clone's write of bytes delivered to its source before the copy is applied", () => {
    assert.equal(originOfWrite(), "applied");
  });

  test("still the machine's: the delivery to the source came after the copy", () => {
    assert.equal(originOfWrite({ delivery: "after" }), "machine");
  });

  test("still the machine's: nothing was delivered to the source", () => {
    assert.equal(originOfWrite({ delivery: "never" }), "machine");
  });

  test("still the machine's: a device that is no clone", () => {
    assert.equal(originOfWrite({ clone: false }), "machine");
    assert.equal(originOfWrite({ writer: B }), "machine");
  });

  test("still the machine's: the clone's store was destroyed and it was not served again", () => {
    assert.equal(originOfWrite({ destroyed: "lost" }), "machine");
  });

  test("after its store was destroyed, the clone's own delivery is what counts", () => {
    assert.equal(originOfWrite({ destroyed: "served-again" }), "applied");
  });
});
