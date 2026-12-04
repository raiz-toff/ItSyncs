/**
 * Cases the mutation check found unpinned in the convergence and device checkers, the ledger
 * observer and the true-state reader. Each test states one rule of simulation-kernel section 5.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, EpochId, FileId, Seq, VaultPath } from "@obsidockd/protocol";
import { sha256ContentHash, utf8Encode } from "@obsidockd/protocol";
import { ScriptedMergePolicy } from "@obsidockd/protocol/testing";
import { GhostLedger } from "#src/ghost/ledger.js";
import { checkInv1, checkInv2, checkInv10 } from "#src/invariants/convergence.js";
import { checkInv7, checkInv11 } from "#src/invariants/device.js";
import type { InvariantFinding, TrueBinding } from "#src/invariants/types.js";
import { LedgerObserver } from "#src/observe.js";
import { newDeviceDisk, newServerDisk, newVaultDisk, readTrueDevice } from "#src/truth.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  C4,
  E1,
  E2,
  F,
  file,
  hold,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const G = file("G");

function assertNoClause(findings: readonly InvariantFinding[], clause: string): void {
  const hit = findings.find((f) => f.clause === clause);
  assert.equal(hit, undefined, `expected no ${clause}, got ${JSON.stringify(findings)}`);
}

/** Device A's local file at P holds C2 instead of the server's C1. */
function divergedContent(): World {
  const w = new World();
  w.dev(A).files = [{ path: P, contentHash: C2 }];
  return w;
}

/** Device A has no binding or file for the live file F. */
function absentOnA(): World {
  const w = new World();
  w.dev(A).files = [];
  w.dev(A).bindings = [];
  return w;
}

/** Device A holds an extra local file at Q that no binding covers. */
function extraLocal(hash: ContentHash): World {
  const w = new World();
  w.dev(A).files.push({ path: Q, contentHash: hash });
  return w;
}

describe("INV-1: a cause and an item are matched by file when both name one, else by path", () => {
  test("a refusal recorded by path explains a blocked item that also names its file", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "blocked", path: P, file: F, contentHash: C2 });
    w.decide(A, "O2", "create", "path-rejected", { file: null, path: P, hash: C2 });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a blocked item reported by path explains a difference on the file at that path", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "blocked", path: P, file: null, contentHash: C2 });
    w.ledger.recordLocalObstacle({ device: A, path: P, file: F });
    assertClean(checkInv1(w.state, w.ledger));
  });
});

describe("INV-1: one standing cause is enough, whatever the others say", () => {
  const blockedAtQ = (local: ContentHash): World => {
    const w = extraLocal(local);
    w.dev(A).items.push({ kind: "blocked", path: Q, file: null, contentHash: local });
    w.decide(A, "O2", "move", "path-collision", { file: null, path: Q, hash: null });
    w.decide(A, "O3", "create", "path-collision", { file: null, path: Q, hash: C2 });
    return w;
  };

  test("a refused create explains the file beside a refused move that cannot", () => {
    const w = blockedAtQ(C2);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: when neither explains it, the content refusal names the reason", () => {
    const w = blockedAtQ(C3);
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:unbound-local",
      /no longer holds the content the server refused/,
    );
  });

  test("a held-local outcome in the current epoch stands beside one from an earlier epoch", () => {
    const w = extraLocal(C2);
    w.dev(A).items.push({ kind: "held", path: Q, file: null, contentHash: C2 });
    w.decide(A, "O2", "reconcile-offer", "held-local", {
      file: null,
      path: Q,
      hash: C2,
      epoch: E1,
    });
    w.ledger.recordEpoch(E2);
    w.state.server.currentEpoch = E2;
    w.decide(A, "O3", "reconcile-offer", "held-local", {
      file: null,
      path: Q,
      hash: C2,
      epoch: E2,
    });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a scripted disappearance stands beside a resolved hold", () => {
    const w = absentOnA();
    w.dev(A).items.push({ kind: "missing", path: P, file: F, contentHash: null });
    w.decide(A, "O2", "delete", "delete-held", { holdId: hold("H1") });
    w.ledger.recordOwnerAction({ action: "accept-hold", target: hold("H1") });
    w.ledger.recordHoldResolved(hold("H1"));
    w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a standing capability is enough beside one that ended", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "quarantine", path: P, file: F, contentHash: null });
    w.ledger.endCause(
      w.ledger.recordDeviceCapability({ device: A, itemKind: "quarantine", path: P, file: F }),
    );
    w.ledger.recordDeviceCapability({ device: A, itemKind: "quarantine", path: P, file: F });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a standing selective-sync rule is enough beside one that ended", () => {
    const w = absentOnA();
    w.dev(A).items.push({ kind: "excluded", path: P, file: F, contentHash: null });
    w.ledger.endCause(w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" }));
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: P });
    assertClean(checkInv1(w.state, w.ledger));
  });
});

describe("INV-1: a refused move keeps its file where the user put it (FR-044, SP-100, SP-109)", () => {
  /**
   * SP-100's end: A moved F onto Q, the server refused it as a path collision because G is live at
   * Q, and A keeps F at Q as a blocked item. A is told about G and cannot place it while F is there.
   * The server's record of the move names neither F nor Q, as server-core's does.
   */
  const refusedMove = (
    options: {
      item?: { path: VaultPath; file: FileId | null };
      local?: ContentHash;
      fBoundAt?: VaultPath;
      sent?: "move" | "folder-move";
      /** A's binding of G. By default it never held G and records the server's G, as rule 2a makes it. */
      gBinding?: TrueBinding;
    } = {},
  ): World => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
    w.syncDevices();
    w.dev(A).files = [{ path: Q, contentHash: options.local ?? C1 }];
    w.dev(A).bindings = [
      { file: F, path: options.fBoundAt ?? Q, baseHash: C1 },
      options.gBinding ?? { file: G, path: Q, baseHash: C2, unheld: true },
    ];
    const folder = options.sent === "folder-move";
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: folder ? "folder-move" : "move",
      file: folder ? null : F,
      path: folder ? null : Q,
      base: folder ? null : R1,
      contentHash: null,
      ...(folder ? { members: [{ file: F, toPath: Q }] } : {}),
    });
    w.decide(A, "O2", folder ? "folder-move" : "move", "path-collision", {
      file: null,
      path: null,
    });
    const item = options.item ?? { path: Q, file: F };
    w.dev(A).items.push({ kind: "blocked", path: item.path, file: item.file, contentHash: null });
    return w;
  };

  test("the refused file's own path difference and G's absence at the path it occupies are exempt", () => {
    const w = refusedMove();
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a refused folder move names each member at its own target", () => {
    const w = refusedMove({ sent: "folder-move" });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a blocked item reported by path is named by the target the move carried", () => {
    const w = refusedMove({ item: { path: Q, file: null } });
    const findings = checkInv1(w.state, w.ledger);
    assertNoClause(findings, "device:path");
    assertFinding(findings, "INV-1", "device:content", /file G holds/);
  });

  test("near miss: the refused move never explains different content in its own file", () => {
    const w = refusedMove({ local: C3 });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:content",
      /file F holds sha256:c3/,
    );
  });

  test("near miss: a blocked file elsewhere does not occupy G's path", () => {
    const w = refusedMove({ fBoundAt: path("notes/c.md") });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /file G holds/);
  });

  test("near miss: a blocked item at another path does not stand for G", () => {
    const w = refusedMove({ item: { path: path("notes/c.md"), file: F } });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /file G holds/);
  });

  test("a held item that names a file still explains a local file that names none, by its path", () => {
    const w = extraLocal(C2);
    w.dev(A).items.push({ kind: "held", path: Q, file: F, contentHash: C2 });
    w.decide(A, "O2", "reconcile-offer", "held-local", { file: null, path: Q, hash: C2 });
    assertClean(checkInv1(w.state, w.ledger));
  });

  // Device A is the one whose F occupies Q, so these read A's findings only.
  const onA = (w: World): InvariantFinding[] =>
    checkInv1(w.state, w.ledger).filter((f) => f.message.startsWith("device A"));
  const RPATH = path("notes/r.md");

  test("near miss: G deleted on the server but still bound on A at Q is a missed delete", () => {
    const w = refusedMove();
    w.commit({
      op: "OGD",
      rev: "RGD",
      kind: "delete",
      hash: C2,
      file: G,
      path: Q,
      state: "deleted",
    });
    assertFinding(onA(w), "INV-1", "device:bound-not-live", /file G is bound at notes\/b.md/);
  });

  test("near miss: G moved by the server to a free path while A binds it at Q is a missed move", () => {
    const w = refusedMove();
    w.commit({ op: "OGM", rev: "RGM", kind: "move", hash: C2, file: G, path: RPATH });
    assertFinding(onA(w), "INV-1", "device:path", /file G is at notes\/b.md/);
  });

  test("near miss: G once held at Q, with a base claiming F's content, is not waiting for Q", () => {
    const w = refusedMove({ gBinding: { file: G, path: Q, baseHash: C1 } });
    w.commit({ op: "OGE", rev: "RGE", kind: "edit", hash: C3, file: G, path: Q });
    assertFinding(
      onA(w),
      "INV-1",
      "device:content",
      /file G holds sha256:c1 but the server has sha256:c3/,
    );
  });

  test("near miss: a G A once held does not wait for Q, though its base is the server's", () => {
    const w = refusedMove({ gBinding: { file: G, path: Q, baseHash: C2 } });
    assertFinding(onA(w), "INV-1", "device:content", /file G holds/);
  });

  // Seed 238 (2026-11-22): a binding the device holds no content of may not have its base rewritten
  // (data-model 3.2, FR-052), so an unheld G waits for Q whatever base it records.
  test("an unheld G whose base is not the server's current G still waits for Q", () => {
    const w = refusedMove({ gBinding: { file: G, path: Q, baseHash: C1, unheld: true } });
    const findings = onA(w);
    assert.ok(
      findings.every((f) => !/file G /.test(f.message)),
      findings.map((f) => f.message).join("\n"),
    );
  });

  test("near miss: an unheld G with a stale base and no occupier's item is still reported", () => {
    const w = refusedMove({ gBinding: { file: G, path: Q, baseHash: C1, unheld: true } });
    w.dev(A).items = [];
    assertFinding(onA(w), "INV-1", "device:content", /file G holds/);
  });

  test("near miss: a held G with a stale base is still reported", () => {
    const w = refusedMove({ gBinding: { file: G, path: Q, baseHash: C3 } });
    assertFinding(onA(w), "INV-1", "device:content", /file G /);
  });

  test("near miss: an unheld G at Q is not waiting for Q once the server moved G away", () => {
    const w = refusedMove();
    w.commit({ op: "OGM", rev: "RGM", kind: "move", hash: C2, file: G, path: RPATH });
    w.dev(A).bindings = [
      { file: F, path: Q, baseHash: C1 },
      { file: G, path: Q, baseHash: C2, unheld: true },
    ];
    const findings = onA(w);
    assertFinding(findings, "INV-1", "device:path", /file G is at notes\/b.md/);
  });

  test("an unheld G waiting for Q is exempt even with no local file at Q", () => {
    const w = refusedMove();
    w.dev(A).files = [];
    const findings = onA(w);
    assert.ok(
      findings.every((f) => !/file G /.test(f.message)),
      findings.map((f) => f.message).join("\n"),
    );
    assertFinding(findings, "INV-1", "device:local-absent", /file F has a binding/);
  });

  test("G never bound on A, waiting for the path F occupies, is exempt", () => {
    const w = refusedMove();
    w.dev(A).bindings = [{ file: F, path: Q, baseHash: C1 }];
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: only a blocked item stands for another file at its path", () => {
    // An excluded item is matched by its path rule alone (seed 10), so a quarantine item, which
    // names its file, is the near miss here.
    const w = refusedMove();
    w.dev(A).items = [{ kind: "quarantine", path: Q, file: F, contentHash: null }];
    w.ledger.recordDeviceCapability({ device: A, itemKind: "quarantine", path: Q, file: F });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /file G holds/);
  });

  test("an excluded item at the path, under a rule in force, explains another file there", () => {
    const w = refusedMove();
    w.dev(A).items = [{ kind: "excluded", path: Q, file: F, contentHash: null }];
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: Q });
    const findings = checkInv1(w.state, w.ledger);
    assert.ok(
      findings.every((f) => !/file G holds/.test(f.message)),
      findings.map((f) => f.message).join("\n"),
    );
  });
});

describe("INV-1 server plain files: what a scripted failure can excuse", () => {
  const setDisk = (w: World, hash: ContentHash): void => {
    w.state.server.plainFiles = [{ path: P, kind: "file", contentHash: hash }];
  };

  test("near miss: a pending removal of another path does not excuse a file left at this one", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", seq: 200n });
    setDisk(w, C1);
    w.syncDevices();
    w.state.server.plainChanges.push({
      seq: 200n as Seq,
      ordinal: 1,
      action: "remove",
      fromPath: Q,
      toPath: null,
      contentHash: null,
      state: "pending",
    });
    w.ledger.recordPlainFailure({ path: P, seq: 200n as Seq });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /not exempt/);
  });

  test("the failure's own change excuses the path, whatever other changes are listed", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2, seq: 200n });
    setDisk(w, C1);
    w.syncDevices();
    w.state.server.plainChanges.push(
      {
        seq: 150n as Seq,
        ordinal: 1,
        action: "write",
        fromPath: null,
        toPath: Q,
        contentHash: C3,
        state: "applied",
      },
      {
        seq: 200n as Seq,
        ordinal: 1,
        action: "write",
        fromPath: null,
        toPath: P,
        contentHash: C2,
        state: "pending",
      },
    );
    w.ledger.recordPlainFailure({ path: P, seq: 200n as Seq });
    assertClean(checkInv1(w.state, w.ledger));
  });
});

describe("INV-1 server plain files: a finding must match the recorded disk change", () => {
  const finding = (
    w: World,
    category: "missing" | "unreadable" | "symlink" | "genuine-edit",
    contentHash: ContentHash | null = null,
  ): void => {
    w.state.server.diskFindings.push({ path: P, category, contentHash, state: "flagged" });
  };

  test("near miss: an unreadable finding does not match a recorded disappearance", () => {
    const w = new World();
    w.ledger.recordDiskMutation({ path: P, disk: { kind: "absent" } });
    w.state.server.plainFiles = [];
    finding(w, "unreadable");
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /does not match/);
  });

  test("a symlink finding matches a change that left the path unreadable", () => {
    const w = new World();
    w.ledger.recordDiskMutation({ path: P, disk: { kind: "unreadable" } });
    w.state.server.plainFiles = [{ path: P, kind: "unreadable" }];
    finding(w, "symlink");
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: a missing finding does not match a change that left the path unreadable", () => {
    const w = new World();
    w.ledger.recordDiskMutation({ path: P, disk: { kind: "unreadable" } });
    w.state.server.plainFiles = [{ path: P, kind: "unreadable" }];
    finding(w, "missing");
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /does not match/);
  });

  test("a later commit ends only a missing exemption, not a matching edit finding beside it", () => {
    const w = new World();
    w.ledger.recordDiskMutation({ path: P, disk: { kind: "file", contentHash: C2 } });
    finding(w, "genuine-edit", C2);
    finding(w, "missing", C2);
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C3 });
    w.syncDevices();
    setDiskAt(w, C2);
    assertClean(checkInv1(w.state, w.ledger));
  });

  function setDiskAt(w: World, hash: ContentHash): void {
    w.state.server.plainFiles = [{ path: P, kind: "file", contentHash: hash }];
  }
});

describe("INV-2 after a rollback: who still holds the content", () => {
  /** C2 was acknowledged, then a rollback removed it while device A still held it. */
  const rolledBack = (
    holder: { path: VaultPath | null; inQueue: boolean } = { path: P, inQueue: false },
  ): World => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
    w.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [{ contentHash: C2, holders: [{ device: A, ...holder }] }],
      removedUndoPoints: [],
    });
    return w;
  };
  const overwrite = (w: World): void => {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
  };
  const send = (w: World, device: DeviceId, id: string, kind: "edit" | "reconcile-offer") => {
    w.ledger.recordOperationSent({
      device,
      operationId: op(id),
      kind,
      file: kind === "edit" ? F : null,
      path: P,
      base: kind === "edit" ? R1 : null,
      contentHash: C2,
    });
  };

  test("another device sending the same content does not keep A as a holder", () => {
    const w = rolledBack();
    send(w, B, "OB", "edit");
    overwrite(w);
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("A offering other content does not keep it as a holder of this one", () => {
    const w = rolledBack();
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OFFER"),
      kind: "reconcile-offer",
      file: null,
      path: P,
      base: null,
      contentHash: C3,
    });
    overwrite(w);
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("another device finishing its reconcile does not close A's window", () => {
    const w = rolledBack();
    w.ledger.recordReconcileFinished(B);
    overwrite(w);
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("near miss: A deleting another file does not release it", () => {
    const w = rolledBack();
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C3 });
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("near miss: another device deleting the file does not release A", () => {
    const w = rolledBack();
    w.ledger.recordUserDelete({ device: B, path: P, localHash: C2 });
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("near miss: another device's store destruction does not release A's queued copy", () => {
    const w = rolledBack({ path: null, inQueue: true });
    w.ledger.recordStoreDestroyed({
      device: B,
      localFiles: [],
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("near miss: a non-acknowledging result after the rollback does not lift the duty", () => {
    const w = rolledBack();
    w.acknowledge(A, "O5", "stale", rev("R1"), C2);
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("a merge acknowledged after the rollback lifts the holder duty for its device version", () => {
    const w = new World();
    w.ledger.recordRollback({
      removedRevisions: [],
      removedHashes: [{ contentHash: C3, holders: [{ device: A, path: P, inQueue: false }] }],
      removedUndoPoints: [],
    });
    w.acknowledge(A, "O5", "merged", rev("R1"), C1, { deviceVersionHash: C3 });
    assertNoClause(checkInv2(w.state, w.ledger), "rollback-holder");
  });

  test("mid-run, another device's finished reconcile does not make A's duty due", () => {
    const w = rolledBack();
    w.state.quiescent = false;
    w.ledger.recordReconcileFinished(B);
    assertClean(checkInv2(w.state, w.ledger));
  });
});

describe("INV-2 after a rollback: the files that can restore the content", () => {
  test("content restored on the file a removed revision belonged to is reachable", () => {
    const w = new World();
    // B's edit put C2 on F. A holds C2 but never sent it.
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("O2"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C2,
    });
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.revisionId !== "R2");
    w.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [{ contentHash: C2, holders: [{ device: A, path: P, inQueue: false }] }],
      removedUndoPoints: [],
    });
    w.commit({ op: "O7", rev: "R7", kind: "edit", hash: C2, origin: "web" });
    w.syncDevices();
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("near miss: a removed revision of other content adds nothing to the family", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "create", hash: C3, file: G, path: Q });
    w.state.server.revisions = w.state.server.revisions.filter(
      (r) => r.revisionId !== "R2" && r.revisionId !== "R3",
    );
    w.ledger.recordRollback({
      removedRevisions: [rev("R2"), rev("R3")],
      removedHashes: [{ contentHash: C2, holders: [{ device: A, path: P, inQueue: false }] }],
      removedUndoPoints: [],
    });
    // C2 now exists only on G, which held other content when it was rolled back.
    w.commit({ op: "O4", rev: "R4", kind: "edit", hash: C2, file: G, path: Q });
    w.syncDevices();
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /not reachable/);
  });

  test("a conflict copy of the rolled-back file can restore the content", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.revisionId !== "R2");
    w.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [{ contentHash: C2, holders: [{ device: A, path: P, inQueue: false }] }],
      removedUndoPoints: [],
    });
    w.ledger.recordUserSave({
      device: B,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.sendConflictCopy(B, "O7", C2, R1);
    w.commit({ op: "O7", rev: "R7", kind: "conflict-copy", hash: C2, file: G, path: Q });
    w.syncDevices();
    assertClean(checkInv2(w.state, w.ledger));
  });
});

describe("INV-10: a held item counts only with its own file and cause", () => {
  /** A's diverged C2 at P, which A reports held and keeps in the file at P. */
  const heldAtP = (): World => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.diverged(A, C2, "stale");
    w.dev(A).files = [{ path: P, contentHash: C2 }];
    w.dev(A).items.push({ kind: "held", path: P, file: null, contentHash: C2 });
    return w;
  };
  const heldLocal = (w: World, device: DeviceId, at: VaultPath, epoch?: EpochId): void => {
    w.decide(device, `H-${device}-${at}`, "reconcile-offer", "held-local", {
      file: null,
      path: at,
      hash: C2,
      ...(epoch === undefined ? {} : { epoch }),
    });
  };

  test("a held item with a standing cause counts, whatever other causes the ledger holds", () => {
    const w = heldAtP();
    heldLocal(w, A, P);
    w.ledger.recordSelectiveSyncRule({ device: B, pathRule: "other/" });
    assertClean(checkInv10(w.state, w.ledger));
  });

  test("near miss: the file at the held path holds other bytes", () => {
    const w = heldAtP();
    heldLocal(w, A, P);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });

  test("near miss: the held-local outcome at that path is from an earlier epoch", () => {
    const w = heldAtP();
    heldLocal(w, A, P, E1);
    w.state.server.currentEpoch = E2;
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });

  test("near miss: the device's held-local outcome names another path", () => {
    const w = heldAtP();
    heldLocal(w, A, Q);
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });

  test("near miss: the held-local outcome at that path belongs to another device", () => {
    const w = heldAtP();
    heldLocal(w, B, P);
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });
});

describe("the ledger observer", () => {
  test("a diverging outcome for an operation this observer never saw on the wire records nothing", () => {
    const ledger = new GhostLedger();
    const observer = new LedgerObserver({
      ledger,
      serverDisk: newServerDisk("11111111-1111-4111-8111-111111111111" as EpochId),
      deviceDisk: () => newDeviceDisk(),
      deviceOfConnection: () => A,
      changed: () => {},
      oracle: new ScriptedMergePolicy(),
    });
    ledger.recordOperationSent({
      device: A,
      operationId: op("O1"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C2,
    });
    observer.serverCommitted({
      operation: {
        operationId: "O1",
        kind: "edit",
        outcome: "stale",
        contentHash: C2,
        base: null,
        target: { kind: "file", file: F },
        result: {},
      },
    } as never);
    assert.equal(ledger.log.diverged.length, 0);
  });
});

describe("the true device", () => {
  test("items at one path are ordered by kind, whatever table they come from", () => {
    const hash = (text: string): ContentHash => sha256ContentHash(utf8Encode(text));
    const store = newDeviceDisk();
    store.tables.held.set("h" as never, { path: P, fileId: null, contentHash: hash("a") } as never);
    store.tables.missing.set("m" as never, { path: P, fileId: "F" as FileId } as never);
    store.tables.exclusions.set(
      "x" as never,
      { kind: "excluded", path: P, fileId: "F" as FileId } as never,
    );
    const device = readTrueDevice("A", store, newVaultDisk(), []);
    assert.deepEqual(
      device.items.map((i) => i.kind),
      ["excluded", "held", "missing"],
    );
  });

  test("only a binding with no held content and no acknowledgement is unheld (FR-050 rule 2a)", () => {
    const store = newDeviceDisk();
    const bind = (file: string, heldContentSeq: bigint, acked: boolean): void => {
      store.tables.bindings.set(
        file as never,
        {
          fileId: file as FileId,
          path: path(`${file}.md`),
          baseHash: C1,
          heldContentSeq: heldContentSeq as Seq,
          lastAck: acked ? { revisionId: "R", seq: 5n as Seq } : null,
        } as never,
      );
    };
    bind("waits", 0n, false);
    bind("held", 3n, false);
    bind("acked", 0n, true);
    bind("both", 3n, true);
    const device = readTrueDevice("A", store, newVaultDisk(), []);
    assert.deepEqual(
      device.bindings.map((b) => [b.file, b.unheld === true]),
      [
        ["acked", false],
        ["both", false],
        ["held", false],
        ["waits", true],
      ],
    );
  });
});

const HELD = path("held.md");

/** Records a user save of `hash` at P on a device, derived from `from`. */
function save(w: World, device: DeviceId, hash: ContentHash, from: ContentHash | null = C1): void {
  w.ledger.recordUserSave({
    device,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function setLocal(w: World, device: DeviceId, hash: ContentHash): void {
  w.dev(device).files = [{ path: P, contentHash: hash }];
}

/** Mid-run, so that only the clauses that hold at every step apply. */
function midRun(): World {
  const w = new World();
  w.state.quiescent = false;
  return w;
}

describe("INV-7: a queue item holds the version it was queued from", () => {
  /** C2 was read and recorded, then superseded locally by C3, so only the queue keeps it. */
  const queuedOnly = (item: {
    contentHash: ContentHash;
    deviceVersionHash: ContentHash | null;
  }) => {
    const w = midRun();
    save(w, A, C2);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.recordEdit(A, C2, "Q1");
    save(w, A, C3, C2);
    setLocal(w, A, C3);
    const queued = w.saveOf(A, C2);
    assert.ok(queued);
    w.dev(A).queue.push({ operationId: op("Q1"), kind: "edit", file: F, path: null, ...item });
    for (const hash of new Set([item.contentHash, item.deviceVersionHash ?? item.contentHash])) {
      w.dev(A).staged.push({ contentHash: hash, readable: true, bytesHash: hash });
    }
    w.ledger.identity.queued(A, op("Q1"), { logical: queued.logical, version: queued.version });
    return w;
  };

  test("an edit queued with its staged bytes keeps the version", () => {
    const w = queuedOnly({ contentHash: C2, deviceVersionHash: null });
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("a merge queued with the device's own version keeps that version", () => {
    const w = queuedOnly({ contentHash: C4, deviceVersionHash: C2 });
    assertClean(checkInv7(w.state, w.ledger));
  });
});

describe("INV-7: a recording in progress is this device's, of this version", () => {
  /** A saved C2, which is in neither its local file nor its queue. */
  const unsaved = (): World => {
    const w = midRun();
    save(w, A, C2);
    return w;
  };

  test("near miss: a read by this device before the save starts nothing", () => {
    const w = midRun();
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C1 });
    save(w, A, C2);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: another device's read after the save starts nothing", () => {
    const w = unsaved();
    w.ledger.recordVaultRead({ device: B, path: P, contentHash: C1 });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  /** A read returned C2 and the device is still recording it. */
  const reading = (before?: (w: World) => void): World => {
    const w = midRun();
    before?.(w);
    save(w, A, C2);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    return w;
  };

  test("a recording in progress is not a loss", () => {
    const w = reading();
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("this device's earlier recording of other content does not end it", () => {
    const w = reading((world) => world.recordEdit(A, C1, "QOLD"));
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("another device's recording after the read does not end it", () => {
    const w = reading();
    w.recordEdit(B, C3, "QB");
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("another device's crash after the read does not end it", () => {
    const w = reading();
    w.ledger.recordDeviceCrash({ device: B });
    assertClean(checkInv7(w.state, w.ledger));
  });
});

describe("INV-7: a confirmed removal covers only that file's own bytes", () => {
  test("near miss: a confirmed removal of the same bytes at another path does not cover it", () => {
    const w = midRun();
    save(w, A, C2);
    w.heldItem(A, "O2", HELD, C2);
    w.confirmRemoval(A, HELD, C2);
    w.removal(A, HELD, C2);
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== HELD);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: a confirmed removal of other bytes at the same path does not cover it", () => {
    const w = midRun();
    save(w, A, C2);
    w.heldItem(A, "O2", P, C3);
    w.confirmRemoval(A, P, C3);
    w.removal(A, P, C3);
    w.dev(A).files = [];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });
});

describe("INV-7 at quiescence: kept on the device for a recorded cause", () => {
  test("near miss: a cause at the path does not keep a version the file no longer holds", () => {
    const w = new World();
    save(w, A, C2);
    setLocal(w, A, C3);
    w.ledger.recordLocalObstacle({ device: A, path: P, file: F });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "latest-at-quiescence", /recorded cause/);
  });

  test("near miss: a held-local outcome for other content does not keep it", () => {
    const w = new World();
    save(w, A, C2);
    setLocal(w, A, C2);
    w.decide(A, "O2", "reconcile-offer", "held-local", { file: null, path: P, hash: C3 });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "latest-at-quiescence", /recorded cause/);
  });

  test("near miss: a quarantine capability is not a cause to keep it local", () => {
    const w = new World();
    save(w, A, C2);
    setLocal(w, A, C2);
    w.ledger.recordDeviceCapability({ device: A, itemKind: "quarantine", path: P, file: F });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "latest-at-quiescence", /recorded cause/);
  });
});

describe("INV-7 held items are this device's own", () => {
  test("removing a file another device holds is not removing a held item here", () => {
    const w = midRun();
    w.heldItem(B, "OB", HELD, C2);
    w.removal(A, HELD, C2);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("near miss: a removal of other content does not account for a vanished held file", () => {
    const w = midRun();
    w.heldItem(A, "O2", HELD, C2);
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== HELD);
    w.removal(A, Q, C2);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "held-vanished", /held\.md/);
  });
});

describe("INV-11: what a delete was derived from", () => {
  test("the content is that of the deleted file, not of a later save elsewhere", () => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: C4,
      priorLocalHash: null,
    });
    w.delete(A, "O3", "R3", rev("R2"), C2);
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("this device's later delete of another file is not this delete's source", () => {
    const w = new World();
    w.delete(A, "O2", "R2", R1);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C3 });
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("another device's delete of the same file is not this delete's source", () => {
    const w = new World();
    w.delete(A, "O2", "R2", R1);
    w.ledger.recordUserDelete({ device: B, path: P, localHash: C3 });
    assertClean(checkInv11(w.state, w.ledger));
  });
});

describe("INV-11: a delete made from a move out of the synced set (FR-045, SP-115)", () => {
  const ARCHIVE = path("archive/a.md");

  /** A's user moves F out of the synced set holding C1, then `between` runs, then A sends the delete. */
  const movedOut = (
    between: (w: World) => void = () => {},
    after: (w: World) => void = () => {},
  ) => {
    const w = new World();
    w.ledger.recordUserMove({
      device: A,
      fromPath: P,
      toPath: ARCHIVE,
      leavesSyncedSet: true,
      localHash: C1,
    });
    between(w);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "delete",
      file: F,
      path: P,
      base: R1,
      contentHash: null,
    });
    after(w);
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    w.decide(A, "O2", "delete", "committed", { base: R1, revisions: [rev("R2")] });
    return w;
  };
  const wrongDerivation = (w: World): void =>
    assertFinding(checkInv11(w.state, w.ledger), "INV-11", "base-content", /derived from/);

  test("the content the file held when it left the set is what the delete removed", () => {
    const w = movedOut();
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("another device's move of the same file out of the set is not this delete's source", () => {
    const w = movedOut((world) =>
      world.ledger.recordUserMove({
        device: B,
        fromPath: P,
        toPath: ARCHIVE,
        leavesSyncedSet: true,
        localHash: C3,
      }),
    );
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("a later move out of the set, after the delete was sent, is not its source", () => {
    const w = movedOut(undefined, (world) =>
      world.ledger.recordUserMove({
        device: A,
        fromPath: ARCHIVE,
        toPath: path("archive/later.md"),
        leavesSyncedSet: true,
        localHash: C3,
      }),
    );
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("a move of the file that stays in the synced set is not a delete's source", () => {
    const w = movedOut((world) =>
      world.ledger.recordUserMove({
        device: B,
        fromPath: P,
        toPath: Q,
        leavesSyncedSet: false,
      }),
    );
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("another file's move out of the set is not this delete's source", () => {
    const w = movedOut((world) => {
      world.ledger.recordSeedFile({ device: A, path: Q, contentHash: C3 });
      world.ledger.recordUserMove({
        device: A,
        fromPath: Q,
        toPath: path("archive/b.md"),
        leavesSyncedSet: true,
        localHash: C3,
      });
    });
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("near miss: a move out of the set holding other content is caught", () => {
    const w = new World();
    w.ledger.recordUserMove({
      device: A,
      fromPath: P,
      toPath: ARCHIVE,
      leavesSyncedSet: true,
      localHash: C3,
    });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "delete",
      file: F,
      path: P,
      base: R1,
      contentHash: null,
    });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    w.decide(A, "O2", "delete", "committed", { base: R1, revisions: [rev("R2")] });
    wrongDerivation(w);
  });
});
