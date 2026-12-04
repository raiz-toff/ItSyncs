/**
 * A pulled revision written at the file's local path, not the server's (seed 466, recovery, 18
 * actions). The user moved F from P to Q and the device queued the move; before it committed, the
 * device pulled revisions of F that the server still journals at P, and wrote their bytes at Q,
 * where it holds F (FR-130: the binding names the file's local path). Those bytes are F's applied
 * content, as at the server's path, so a later read of them is provenance (G4): after the user's
 * next move is lost in a crash, the device's create of the file at the new path traces to them.
 * Bytes written at a path where the device held another file, or bytes no delivery of F carried,
 * stay the machine's.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("notes/moved.md");
const Z = path("daily/b.md");

/** A moves F to Q (queued); B's edit to C2 commits at P, and A writes its bytes at Q. */
function appliedAtQ(w: World, written: ContentHash = C2): void {
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  w.edit(B, "OB", "R2", C2, R1, C1);
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: written });
}

function originAt(w: World, at: VaultPath): string | undefined {
  const ref = w.ledger.identity.occupant(A, at);
  return ref === null ? undefined : w.ledger.identity.version(ref.version)?.origin;
}

describe("a delivered revision written at the file's local path is applied content", () => {
  test("seed 466 shape: the bytes are F's, and a create after a lost move traces to them", () => {
    const w = new World();
    appliedAtQ(w);
    assert.equal(originAt(w, Q), "applied");
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: Z, leavesSyncedSet: false });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
    w.ledger.recordVaultRead({ device: A, path: Z, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: Z },
    });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: Z,
      base: null,
      contentHash: C2,
    });
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  test("near miss: bytes no delivery of F carried stay the machine's", () => {
    const w = new World();
    appliedAtQ(w, C3);
    assert.equal(originAt(w, Q), "machine");
  });

  test("near miss: a delivery of F written where the device holds another file stays the machine's", () => {
    const w = new World();
    const X = path("notes/x.md");
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.edit(B, "OB", "R2", C2, R1, C1);
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
    w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C2 });
    assert.equal(originAt(w, X), "machine");
    assert.equal(w.ledger.identity.linkOf(file("F")) !== null, true);
  });
});
