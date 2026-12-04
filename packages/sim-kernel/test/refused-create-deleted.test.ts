/**
 * FR-143, FR-044, INV-7 and INV-10 (2026-11-22): a create the server refused for its path
 * (`path-rejected`, `path-collision` or `not-representable`) stays blocked with its content staged.
 * When the user then deletes that local file, or deleted it while the create was still queued, the
 * device clears the refused create. The version whose only queue item was that create owes nothing
 * more once the ledger records the user's explicit delete of the file on that device, a delete the
 * device took in.
 *
 * Still reported: the same content dropped with no user delete, a refused create dropped after a
 * user edit (the new content carries the duty), a delete the device never took in, and a create
 * the server did not refuse.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Outcome } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { checkInv7 } from "#src/invariants/device.js";
import { versionLossExempt } from "#src/invariants/shared.js";
import { A, C2, C3, op, path, World } from "./invariant-fixtures.js";

const X = path("projects");

/** The user saves a new file at X on A, which A reads, queues and sends as a create. */
function created(w: World): UserSave {
  const version = w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
  w.ledger.recordContentStaged({ device: A, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: X },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: X,
    base: null,
    contentHash: C2,
  });
  return version;
}

function refused(w: World, outcome: Outcome = "path-rejected"): UserSave {
  const version = created(w);
  w.decide(A, "OC", "create", outcome, { file: null, path: X, hash: C2 });
  return version;
}

function userDeletes(w: World, localHash = C2): void {
  w.ledger.recordUserDelete({ device: A, path: X, localHash });
}

/** INV-7's findings, with device A holding neither the file nor a queue item. */
function lost(w: World): string[] {
  return checkInv7(w.state, w.ledger).map((f) => `${f.clause}: ${f.message}`);
}

describe("a refused create the user then deletes (FR-143, FR-044)", () => {
  for (const outcome of ["path-rejected", "path-collision", "not-representable"] as const) {
    test(`owes nothing more after ${outcome} and the user's delete`, () => {
      const w = new World();
      const version = refused(w, outcome);
      userDeletes(w);
      assert.equal(versionLossExempt(w.state, w.ledger, version), true);
      assert.deepEqual(lost(w), []);
    });
  }

  test("still reported: the content dropped with no user delete", () => {
    const w = new World();
    const version = refused(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    assert.ok(lost(w).some((m) => m.startsWith("unacknowledged-lost") && m.includes(C2)));
  });

  test("owes nothing more: the user deleted the file while its create was still queued (SP-381)", () => {
    const w = new World();
    const version = created(w);
    userDeletes(w);
    w.decide(A, "OC", "create", "path-rejected", { file: null, path: X, hash: C2 });
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(lost(w), []);
  });

  test("still reported: a delete while the create was queued that the device never took in", () => {
    const w = new World();
    const version = created(w);
    userDeletes(w);
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    w.decide(A, "OC", "create", "path-rejected", { file: null, path: X, hash: C2 });
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });

  test("still reported: a delete while the create was queued, and the create not refused", () => {
    const w = new World();
    const version = created(w);
    userDeletes(w);
    w.decide(A, "OC", "create", "retry-later", { file: null, path: X, hash: C2 });
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });

  test("still reported: a user edit after the refusal, whose new content carries the duty", () => {
    const w = new World();
    const first = refused(w);
    const edited = w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: X, contentHash: C3 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C3,
      target: { queued: op("OC") },
    });
    userDeletes(w, C3);
    assert.equal(versionLossExempt(w.state, w.ledger, first), false);
    assert.equal(versionLossExempt(w.state, w.ledger, edited), false);
    assert.ok(lost(w).some((m) => m.startsWith("unacknowledged-lost") && m.includes(C3)));
  });

  test("still reported: a user delete the device never took in", () => {
    const w = new World();
    const version = refused(w);
    userDeletes(w);
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });

  test("still reported: a create the server did not refuse", () => {
    const w = new World();
    const version = created(w);
    w.decide(A, "OC", "create", "retry-later", { file: null, path: X, hash: C2 });
    userDeletes(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    assert.ok(lost(w).some((m) => m.startsWith("unacknowledged-lost") && m.includes(C2)));
  });
});
