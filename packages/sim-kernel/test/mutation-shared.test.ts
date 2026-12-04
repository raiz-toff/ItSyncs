/**
 * Tests that pin down the shared invariant helpers and the INV-3, INV-4 and INV-6 checkers where
 * the mutation check (R3-M11) found no test that would notice a change. Each test states the
 * behaviour simulation-kernel section 5 and the helpers' own contracts ask for.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Seq, VaultPath } from "@obsidockd/protocol";
import type { RetainedRevisionFact, UserSave, VersionId } from "#src/ghost/ledger.js";
import { checkInv3, checkInv4, checkInv6 } from "#src/invariants/journal.js";
import {
  acknowledgedDuties,
  firstDifference,
  retentionExempts,
  traceDeletes,
  versionLossExempt,
} from "#src/invariants/shared.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  C4,
  check,
  E1,
  F,
  file,
  h,
  hold,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/b.md");
const OUTSIDE = path("outside/a.md");

function saveOf(w: World, hash = C2): UserSave {
  const save = w.saveOf(A, hash);
  assert.ok(save, `device A saved ${hash}`);
  return save;
}

function traceOf(w: World, revisionId: string) {
  const trace = traceDeletes(w.ledger).find((t) => t.revision.revisionId === revisionId);
  assert.ok(trace, `a trace for ${revisionId}`);
  return trace;
}

describe("retentionExempts (G6)", () => {
  const lawful = (revisionId: string, onFile = F, at: VaultPath = P): RetainedRevisionFact => ({
    revisionId: rev(revisionId),
    file: onFile,
    path: at,
    belowFloor: true,
    current: false,
    conflictCopy: false,
    heldDelete: false,
    pinned: false,
    undoPoint: false,
  });

  const dropBytes = (w: World, hash = C2): void => {
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== hash);
  };

  /** C2 committed as R2 and superseded by R3, with its bytes gone from the blob store. */
  const retained = (acknowledged: boolean): World => {
    const w = new World();
    if (acknowledged) {
      w.edit(A, "O2", "R2", C2, R1, C1);
    } else {
      w.userEdit(A, "O2", C2, R1, C1);
      w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    }
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    dropBytes(w);
    return w;
  };

  const removeC2 = (w: World, facts = [lawful("R2")]): void => {
    w.ledger.recordRetentionFloor(1000n as Seq);
    const removal = w.ledger.recordRetentionRemoval({ contentHash: C2, revisions: facts });
    assert.equal(removal.lawful, true);
  };

  const exempt = (w: World, version: UserSave | { logical: string; version: string } = saveOf(w)) =>
    retentionExempts(w.state.server, w.ledger, version as UserSave, C2);

  test("an acknowledged version whose bytes retention lawfully removed is exempt", () => {
    const w = retained(true);
    removeC2(w);
    assert.equal(exempt(w), true);
  });

  test("the exemption holds when the blob store is empty", () => {
    const w = retained(true);
    removeC2(w);
    w.state.server.blobs = [];
    assert.equal(exempt(w), true);
  });

  test("bytes still in the blob store are no loss, so nothing is exempted", () => {
    const w = retained(true);
    removeC2(w);
    w.state.server.blobs.push({ contentHash: C2, readable: true, bytesHash: C2 });
    assert.equal(exempt(w), false);
  });

  test("a version the server held as its current revision, with no acknowledgement, is exempt", () => {
    const w = new World();
    // The server already holds C2 as F's current revision when the user saves the same bytes.
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    const version = w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    assert.notEqual(w.ledger.identity.heldByServerAt(version.version), null);
    assert.equal(w.ledger.log.acknowledgements.length, 0);
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    dropBytes(w);
    removeC2(w);
    assert.equal(exempt(w, version), true);
  });

  test("an acknowledgement of another operation, with no provenance, discharges nothing", () => {
    const w = retained(false);
    assert.equal(w.ledger.identity.heldByServerAt(saveOf(w).version), null);
    // O3 was never sent by a device, so it carries no version at all.
    w.acknowledge(A, "O3", "committed", rev("R3"), C3);
    assert.equal(w.ledger.log.acknowledgements[0]?.binding, "this-operation");
    removeC2(w);
    assert.equal(exempt(w), false);
  });

  test("an acknowledgement that arrives only after the removal does not exempt it", () => {
    const w = retained(false);
    removeC2(w);
    w.acknowledge(A, "O2", "committed", rev("R2"), C2);
    assert.equal(exempt(w), false);
  });

  test("an acknowledgement of other bytes than the version's own does not discharge it", () => {
    const w = retained(false);
    w.acknowledge(A, "O2", "committed", rev("R2"), C4);
    assert.equal(w.ledger.log.acknowledgements[0]?.binding, "this-operation");
    removeC2(w);
    assert.equal(exempt(w), false);
  });

  test("an acknowledgement naming a revision of an unrelated file does not discharge it", () => {
    const w = retained(false);
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
    dropBytes(w);
    w.acknowledge(A, "O2", "committed", rev("RG"), C2);
    assert.equal(w.ledger.log.acknowledgements[0]?.binding, "current-revision");
    removeC2(w);
    assert.equal(exempt(w), false);
  });

  test("a version the ledger never knew is not exempt", () => {
    const w = retained(true);
    removeC2(w);
    assert.equal(exempt(w, { logical: saveOf(w).logical, version: "V999" as VersionId }), false);
  });

  test("a removal that also took another file's copy of the bytes still exempts the version", () => {
    const w = retained(true);
    w.commit({ op: "OG1", rev: "RG1", kind: "create", hash: C2, file: G, path: Q });
    w.commit({ op: "OG2", rev: "RG2", kind: "edit", hash: C4, file: G, path: Q });
    dropBytes(w);
    removeC2(w, [lawful("R2"), lawful("RG1", G, Q)]);
    assert.equal(exempt(w), true);
  });

  test("the retained revision must still name the removed bytes at the same path", () => {
    const w = retained(true);
    removeC2(w);
    w.state.server.revisions = w.state.server.revisions.map((r) =>
      r.revisionId === rev("R2") ? { ...r, path: Q } : r,
    );
    assert.equal(exempt(w), false);
  });
});

describe("acknowledgedDuties", () => {
  test("an operation with no provenance leaves its duty on the file it named", () => {
    const w = new World();
    // Nothing was read before the send, so the operation carries no version (G4).
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C2,
    });
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    const ack = w.acknowledge(A, "O2", "committed", rev("R2"), C2);
    const duties = acknowledgedDuties(w.ledger, ack);
    assert.deepEqual(
      duties.map((duty) => ({ hash: duty.hash, family: [...duty.family], version: duty.version })),
      [{ hash: C2, family: [F], version: null }],
    );
  });
});

describe("versionLossExempt (Reading 1, server copy discharges)", () => {
  /** A saved C2, a read returned it, it was sent as O2 and committed as R2. */
  const committed = (): World => {
    const w = new World();
    w.userEdit(A, "O2", C2, R1, C1);
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "O2", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    return w;
  };

  const supersede = (w: World): void => {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
  };

  const destroy = (w: World, device = A): void => {
    w.ledger.recordStoreDestroyed({
      device,
      localFiles: [{ path: P, contentHash: C3 }],
      storeHashes: [C2, C3],
      serverDurableHashes: [C2],
    });
  };

  test("a superseded version the server durably holds is discharged at the loss", () => {
    const w = committed();
    supersede(w);
    destroy(w);
    assert.equal(versionLossExempt(w.state, w.ledger, saveOf(w)), true);
  });

  test("a store destroyed on another device discharges nothing for this one", () => {
    const w = committed();
    supersede(w);
    destroy(w, B);
    assert.equal(versionLossExempt(w.state, w.ledger, saveOf(w)), false);
  });

  test("a version the user had not moved on from is not discharged", () => {
    const w = committed();
    destroy(w);
    assert.equal(versionLossExempt(w.state, w.ledger, saveOf(w)), false);
  });

  test("a commit holding the version among other revisions shows the server held it", () => {
    const w = new World();
    w.userEdit(A, "O2", C2, R1, C1);
    w.ledger.identity.seedOperation(op("M1"));
    w.ledger.recordCommit({
      epoch: E1,
      seq: 102n as Seq,
      check: check("merge"),
      kind: "merge",
      operationId: op("M1"),
      revisions: [
        {
          revisionId: rev("R2"),
          file: F,
          ordinal: 2,
          contentHash: C2,
          path: P,
          state: "live",
          origin: "device",
          role: "device-version",
        },
        {
          revisionId: rev("R3"),
          file: F,
          ordinal: 3,
          contentHash: C4,
          path: P,
          state: "live",
          origin: "device",
          role: "merged",
        },
      ],
      plainChangePaths: [P],
    });
    supersede(w);
    destroy(w);
    // Before quiescence the discharge needs only the ledger's own commit.
    w.state.quiescent = false;
    assert.equal(versionLossExempt(w.state, w.ledger, saveOf(w)), true);
  });
});

describe("versionLossExempt (crash before staging)", () => {
  /** A saved C2 and a read returned it, so Reading 3 alone does not exempt it. */
  const savedAndRead = (w: World): UserSave => {
    const version = w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    return version;
  };

  /** A second file at Q holding the same bytes, read on the same device. */
  const sameBytesElsewhere = (w: World): UserSave => {
    const other = w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    return other;
  };

  const crash = (w: World, version: UserSave): void => {
    w.ledger.recordDeviceCrash({ device: A });
    const last = w.ledger.log.crashes.at(-1);
    assert.ok(last?.discardedVersions.includes(version.version), "the crash discarded it");
  };

  const supersede = (w: World): void => {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
  };

  test("a crash that discarded the version before any staging exempts it", () => {
    const w = new World();
    const version = savedAndRead(w);
    crash(w, version);
    supersede(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
  });

  test("bytes staged only after the version was superseded do not restore the duty", () => {
    const w = new World();
    const version = savedAndRead(w);
    crash(w, version);
    supersede(w);
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
  });

  // Decision R (2026-11-23) changed this test: bytes staged before the crash, with the later save
  // after the restart and no read in between, no longer keep the duty. Bytes staged after the
  // crash show the device knows the version again, for every version the staging names.
  test("bytes staged after the crash for this version and another file keep the duty", () => {
    const w = new World();
    const version = savedAndRead(w);
    const other = sameBytesElsewhere(w);
    crash(w, version);
    w.ledger.recordDeviceRestart(A);
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    const staged = w.ledger.log.contentStaged.at(-1);
    assert.deepEqual(
      staged?.versions.map((v) => v.version),
      [version.version, other.version],
    );
    supersede(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });

  test("decision R: bytes staged only before the crash, saved over after the restart, owe nothing", () => {
    const w = new World();
    const version = savedAndRead(w);
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    crash(w, version);
    w.ledger.recordDeviceRestart(A);
    supersede(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
  });

  test("another file's queue item recorded on the device does not keep this version's duty", () => {
    const w = new World();
    const version = savedAndRead(w);
    const other = sameBytesElsewhere(w);
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("QW"),
      contentHash: C2,
      target: { path: Q },
    });
    assert.equal(w.ledger.log.editsRecorded.at(-1)?.version?.version, other.version);
    crash(w, version);
    supersede(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
  });

  test("a queue item with no provenance does not keep this version's duty", () => {
    const w = new World();
    const version = savedAndRead(w);
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("QX"),
      contentHash: h("never-read"),
      target: { file: F },
    });
    assert.equal(w.ledger.log.editsRecorded.at(-1)?.version, null);
    crash(w, version);
    supersede(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
  });

  test("the version durably queued after the crash, before it was superseded, keeps its duty", () => {
    const w = new World();
    const version = savedAndRead(w);
    crash(w, version);
    w.ledger.recordDeviceRestart(A);
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("Q2"),
      contentHash: C2,
      target: { file: F },
    });
    assert.equal(w.ledger.log.editsRecorded.at(-1)?.version?.version, version.version);
    supersede(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });
});

describe("traceDeletes (INV-3)", () => {
  /** An earlier hold on another file, for an operation that never reached the ledger's wire. */
  const otherHold = (w: World): void => {
    w.decide(B, "D0", "delete", "delete-held", { file: G, path: Q, holdId: hold("H0") });
  };

  /** A's delete of F was held as H1. */
  const heldDelete = (w: World, heldFile = F): void => {
    w.userDelete(A, "D2", R1);
    w.decide(A, "D2", "delete", "delete-held", { base: R1, holdId: hold("H1"), file: heldFile });
  };

  const commitDelete = (w: World, id = "S9"): void => {
    w.commit({ op: id, rev: "R2", kind: "delete", hash: C1, state: "deleted" });
  };

  test("an owner's accept-hold explains a delete committed under the server's own operation", () => {
    const w = new World();
    otherHold(w);
    heldDelete(w);
    w.ledger.recordOwnerAction({ action: "accept-hold", target: "H1" });
    commitDelete(w);
    const trace = traceOf(w, "R2");
    assert.equal(trace.failure, null);
    assert.equal(trace.namedBase, R1);
  });

  test("an accept-hold issued only after the commit explains nothing", () => {
    const w = new World();
    heldDelete(w);
    commitDelete(w);
    w.ledger.recordOwnerAction({ action: "accept-hold", target: "H1" });
    assert.match(traceOf(w, "R2").failure ?? "", /no device sent/);
  });

  test("an owner action other than accept-hold explains nothing", () => {
    const w = new World();
    heldDelete(w);
    w.ledger.recordOwnerAction({ action: "restore-hold", target: "H1" });
    commitDelete(w);
    assert.match(traceOf(w, "R2").failure ?? "", /no device sent/);
  });

  test("accepting a hold on another file explains nothing about this one", () => {
    const w = new World();
    heldDelete(w, G);
    w.ledger.recordOwnerAction({ action: "accept-hold", target: "H1" });
    commitDelete(w);
    assert.match(traceOf(w, "R2").failure ?? "", /no device sent/);
  });

  test("a recorded owner Accept uses the delete held under its own hold", () => {
    const w = new World();
    otherHold(w);
    heldDelete(w);
    w.ledger.recordOwnerAccept({ holdId: hold("H1"), operationId: op("S9"), observedRevision: R1 });
    commitDelete(w);
    const trace = traceOf(w, "R2");
    assert.equal(trace.failure, null);
    assert.equal(trace.observedRevision, R1);
  });

  test("a device's own delete is explained while another delete is held", () => {
    const w = new World();
    otherHold(w);
    w.delete(A, "D2", "R2", R1);
    assert.equal(traceOf(w, "R2").failure, null);
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("the user's delete of another file does not explain a delete of this one", () => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C4, file: G, path: Q });
    w.ledger.recordSeedFile({ device: A, path: Q, contentHash: C4 });
    const other = w.ledger.recordUserDelete({ device: A, path: Q, localHash: C4 });
    assert.notEqual(other.logical, null);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("D2"),
      kind: "delete",
      file: F,
      path: P,
      base: R1,
      contentHash: null,
    });
    commitDelete(w, "D2");
    w.decide(A, "D2", "delete", "committed", { base: R1, revisions: [rev("R2")] });
    assert.match(traceOf(w, "R2").failure ?? "", /never asked for/);
  });

  const moveThenDelete = (leavesSyncedSet: boolean): World => {
    const w = new World();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: OUTSIDE, leavesSyncedSet });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("D2"),
      kind: "delete",
      file: F,
      path: P,
      base: R1,
      contentHash: null,
    });
    commitDelete(w, "D2");
    w.decide(A, "D2", "delete", "committed", { base: R1, revisions: [rev("R2")] });
    return w;
  };

  test("a move out of the synced set explains a delete operation", () => {
    const w = moveThenDelete(true);
    assert.equal(traceOf(w, "R2").failure, null);
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("a move that stays in the synced set does not explain a delete operation", () => {
    const w = moveThenDelete(false);
    assert.match(traceOf(w, "R2").failure ?? "", /never asked for/);
  });
});

describe("INV-3 local removals matched by logical file", () => {
  const deliver = (w: World, device: typeof A, onFile: typeof F, revisionId: string, at = P) => {
    w.ledger.recordEntryDelivered({
      device,
      epoch: E1,
      seq: 102n as Seq,
      kind: "delete",
      file: onFile,
      revision: rev(revisionId),
      path: at,
    });
  };

  test("a removal at the file's new local path is matched by its logical file", () => {
    const w = new World();
    w.delete(B, "O2", "R2", R1);
    deliver(w, A, F, "R2");
    const logical = w.ledger.identity.linkOf(F);
    assert.ok(logical);
    w.removal(A, Q, C1, { logical });
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("a delete of another file at the same path does not justify the removal", () => {
    const w = new World();
    w.commit({ op: "OG1", rev: "RG1", kind: "create", hash: C1, file: G, path: Q });
    w.commit({
      op: "OG2",
      rev: "RG2",
      kind: "delete",
      hash: C1,
      file: G,
      path: Q,
      state: "deleted",
    });
    deliver(w, A, G, "RG2", P);
    w.removal(A, P, C1);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no journaled delete/);
  });

  test("a device removing an older revision's content applies the delete", () => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.delete(A, "O3", "R3", rev("R2"), C2);
    deliver(w, B, F, "R3");
    // B never took R2, so its file still held C1.
    w.removal(B, P, C1);
    assertClean(checkInv3(w.state, w.ledger));
  });
});

describe("INV-4 and INV-6 edges", () => {
  test("a partial transfer is reported even when the user saved other content", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordPartialTransfer(C3);
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "partial-transfer", /partial transfer/);
  });

  test("a journal holding one sequence twice in an epoch is out of order", () => {
    const w = new World();
    const [first] = w.state.server.journal;
    assert.ok(first);
    w.state.server.journal.push({ ...first, operationId: op("O9") });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "journal-order", /101 after 101/);
  });

  test("a reconcile that finished before both applies does not reset the order", () => {
    const w = new World();
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "apply-order", /101 after 102/);
  });
});

describe("firstDifference", () => {
  test("tells numbers and booleans apart", () => {
    assert.equal(firstDifference(1, 2), "$");
    assert.equal(firstDifference(true, false), "$");
    assert.equal(firstDifference({ a: 1 }, { a: 2 }), "$.a");
    assert.equal(firstDifference(3, 3), null);
  });

  test("an array against a record differs at the root", () => {
    assert.equal(firstDifference([1], { x: 1 }), "$");
    assert.equal(firstDifference({ x: 1 }, [1]), "$");
    assert.equal(firstDifference([1, 2], [1, 3]), "$[1]");
  });
});
