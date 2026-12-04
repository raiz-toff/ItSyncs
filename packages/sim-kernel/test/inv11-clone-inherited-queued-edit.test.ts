/**
 * INV-11 and a clone's save of its inherited file, sent behind an edit its copied queue held (seed
 * 486, device D). On A the user's edit C2 was queued, the user saved C3 over it, and the harness
 * cloned A onto D before A read C3. D sends the copied edit, then C3 on that edit's own revision:
 * C3 was derived from C2, which the source's own save records.
 *
 * Still reported: an edit on a revision committed after the copy by any other operation.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, QueueTarget } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C1, C2, C3, C4, F, op, P, R1, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";

interface Options {
  /** The queue the clone copied holds A's edit. */
  readonly copied?: boolean;
  /** A queued its edit before the copy. */
  readonly queuedOnSource?: boolean;
  /** A's C3 was derived from the queued edit's content. */
  readonly derivedFromEdit?: boolean;
  /** The base is a web edit with the same bytes, not the queued edit's own commit. */
  readonly otherCommit?: boolean;
}

function world(options: Options = {}): string[] {
  const w = new World();
  const save = (hash: ContentHash, from: ContentHash) =>
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: hash,
      derivedFromHash: from,
      priorLocalHash: from,
    });
  save(C2, C1);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  if (options.queuedOnSource ?? true) {
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OQ"),
      contentHash: C2,
      target: { file: F },
    });
  }
  const fromEdit = options.derivedFromEdit ?? true;
  if (!fromEdit) save(C4, C2);
  save(C3, fromEdit ? C2 : C4);
  w.ledger.recordClonedStore(D, [{ fileId: F, path: P, baseHash: C1 }]);
  const target: QueueTarget = { kind: "file", file: F };
  const queue = [{ operationId: op("OQ"), kind: "edit" as const, target }];
  w.ledger.recordClonedQueue(A, D, (options.copied ?? true) ? queue : []);
  w.ledger.recordSeedFile({ device: D, path: P, contentHash: C3 });
  w.ledger.recordVaultRead({ device: D, path: P, contentHash: C3 });
  if (options.otherCommit) {
    w.commit({ op: "OW", rev: "R2", kind: "edit", hash: C2, origin: "web" });
  } else {
    w.ledger.recordOperationSent({
      device: D,
      operationId: op("OQ"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C2,
    });
    w.commit({ op: "OQ", rev: "R2", kind: "edit", hash: C2 });
  }
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: rev("R2"),
    contentHash: C3,
  });
  w.commit({ op: "OE", rev: "R9", kind: "edit", hash: C3 });
  w.decide(D, "OE", "edit", "committed", { base: rev("R2"), hash: C3, revisions: [rev("R9")] });
  w.acknowledge(D, "OE", "committed", rev("R9"), C3);
  return checkInv11(w.state, w.ledger)
    .filter((f) => f.message.includes("OE"))
    .map((f) => f.clause);
}

describe("INV-11: a clone's inherited save sent behind its copied queue's edit", () => {
  test("seed 486: the change is derived from the queued edit's content", () => {
    assert.deepEqual(world(), []);
  });

  test("still reported: the copied queue did not hold the edit", () => {
    assert.deepEqual(world({ copied: false }), ["unknown-derivation"]);
  });

  test("still reported: the source had not queued the edit before the copy", () => {
    assert.deepEqual(world({ queuedOnSource: false }), ["unknown-derivation"]);
  });

  test("still reported: the source's save was derived from other content than the queued edit's", () => {
    assert.deepEqual(world({ derivedFromEdit: false }), ["unknown-derivation"]);
  });

  test("still reported: the base is another operation's commit of the same bytes", () => {
    assert.deepEqual(world({ otherCommit: true }), ["unknown-derivation"]);
  });
});
