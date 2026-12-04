/**
 * Decision F on a running device (FR-130; seed 2339, device A). A save of F at P waits in the event
 * list (FR-136). The user deletes F and saves a brand-new file at P before the device gets there.
 * The read for the waiting save finds the new file, so the device queues its bytes as an edit of F
 * before it ever handles the delete event. The delete is taken in as nothing, as when its own check
 * finds a file (`ghost-delete-check-occupied.test.ts`).
 *
 * Still reported: a hash check made after the delete that found the path empty, a read made only
 * before the delete, and bytes of a file elsewhere.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, C4, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("notes/q.md");

interface Options {
  readonly foundEmpty?: boolean;
  readonly readAt?: typeof P;
  readonly readOnlyBefore?: boolean;
  /** The device read the save of F before the user deleted F, or the user made none. */
  readonly nothingWaits?: "read" | "no-save";
}

function shape(options: Options = {}): string[] {
  const w = new World();
  const saved = (at: typeof P, hash: typeof C1) =>
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: hash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  saved(Q, C3);
  const held = options.nothingWaits === "no-save" ? C1 : C4;
  if (held === C4) {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C4,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
  }
  if (options.readOnlyBefore || options.nothingWaits === "read") {
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: held });
  }
  w.ledger.recordUserDelete({ device: A, path: P, localHash: held });
  saved(P, C2);
  if (options.foundEmpty) w.ledger.recordVaultHash({ device: A, path: P, contentHash: null });
  const at = options.readAt ?? P;
  const hash = at === P ? C2 : C3;
  if (!options.readOnlyBefore) {
    w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  }
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: hash,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: hash,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("the read for a save that waited before the delete found the new file: its edit of F traces", () => {
  assert.deepEqual(shape(), []);
});

test("still reported: a hash check after the delete found the path empty", () => {
  assert.notDeepEqual(shape({ foundEmpty: true }), []);
});

test("still reported: the device had read the file's last save, so nothing waited before the delete", () => {
  assert.notDeepEqual(shape({ nothingWaits: "read" }), []);
});

test("still reported: the user made no save of the file before deleting it", () => {
  assert.notDeepEqual(shape({ nothingWaits: "no-save" }), []);
});

test("still reported: the bytes were read at another path", () => {
  assert.notDeepEqual(shape({ readAt: Q }), []);
});

test("still reported: the device read the path only before the delete", () => {
  assert.notDeepEqual(shape({ readOnlyBefore: true }), []);
});
