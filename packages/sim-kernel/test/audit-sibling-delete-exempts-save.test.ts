/**
 * AUDIT: expected to FAIL on this branch (the two "control" tests pass).
 *
 * Targets: `deletesFileOf` / `userDeleteBetween` in invariants/shared.ts (commits 3884784 and
 * 559ebd5), and through them `supersededAt` (2b45351), `versionLossExempt` and
 * `checkLatestAtQuiescence` (invariants/device.ts).
 *
 * Wrong behaviour: a device has TWO local files of one logical file, or a file plus the file an
 * unobserved move left of it. The user saves in one and deletes the OTHER. The device then drops
 * the save (it is in neither the local file nor the queue, and the server never had it). The
 * delete is matched by logical file (or move-copy family) only, never by the local file or version
 * it removed, so the dropped save counts as "superseded by the user's explicit delete": INV-7
 * reports neither unacknowledged-lost nor latest-at-quiescence.
 *  - P5: the two local files are the original at P and the adopted conflict copy at Q (FR-030).
 *  - P6: the user moved the file P -> Q while A was down (never taken in), A fetched F again at P,
 *    the user saved at P and deleted the file at Q.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, FileId, RevisionId, Seq, VaultPath } from "@obsidockd/protocol";
import { checkInv7, checkInv11 } from "#src/invariants/device.js";
import { checkInv3 } from "#src/invariants/journal.js";
import { versionLossExempt } from "#src/invariants/shared.js";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  E1,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

// Kept so every audit file shares one helper block, whatever each test uses.
void [checkInv7, checkInv11, checkInv3, versionLossExempt, B, C1, C4, E1, R1];
void (0 as unknown as Seq);

const G = file("G");
const H = file("H");
const Q = path("notes/a-copy.md");
const Q2 = path("notes/a-copy-2.md");
const RG1 = rev("RG1");

function sendDelete(
  w: World,
  d: {
    readonly file: FileId;
    readonly at: VaultPath;
    readonly base: RevisionId;
    readonly hash: ContentHash;
    readonly revision: string;
  },
): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O5"),
    kind: "delete",
    file: d.file,
    path: d.at,
    base: d.base,
    contentHash: null,
  });
  w.commit({
    op: "O5",
    rev: d.revision,
    kind: "delete",
    hash: d.hash,
    file: d.file,
    path: d.at,
    state: "deleted",
  });
  w.decide(A, "O5", "delete", "committed", {
    base: d.base,
    file: d.file,
    path: d.at,
    revisions: [rev(d.revision)],
  });
}

function copyOfC2(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
}

function userSave(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

function all(w: World): string[] {
  return [
    ...w.ledger.identity.findings.map((f) => `${f.invariant} ${f.clause}`),
    ...checkInv3(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`),
    ...checkInv11(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}: ${f.message}`),
  ];
}

// Part of the shared helper block; this file's cases do not use them.
void [H, Q2, sendDelete, userSave, all];

/** A's C2 ends as copy G at Q; A moves its file there and fetches F's current C3 at P. */
function adopted(w: World): void {
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  copyOfC2(w);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
}

describe("AUDIT 3884784/559ebd5: a delete of another local file must not exempt a save", () => {
  test("P5: a save in the adopted copy is dropped after the user deletes the ORIGINAL", () => {
    const w = new World();
    adopted(w);
    const lost = w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C4,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C4 });
    w.syncDevices();
    console.log(
      "P5 occupant Q",
      w.ledger.identity.occupant(A, Q),
      "lost",
      lost.logical,
      lost.version,
      "devfiles",
      w.dev(A).files,
    );
    const found = checkInv7(w.state, w.ledger).map(
      (f) => `${f.invariant} ${f.clause}: ${f.message}`,
    );
    console.log("P5", found, versionLossExempt(w.state, w.ledger, lost));
    assert.ok(found.some((f) => f.includes("sha256:c4")));
  });

  test("P5c: control, no delete of the original: the dropped save is reported", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C4,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C4 });
    w.syncDevices();
    const found = checkInv7(w.state, w.ledger).map(
      (f) => `${f.invariant} ${f.clause}: ${f.message}`,
    );
    console.log("P5c", found);
    assert.ok(found.some((f) => f.includes("sha256:c4")));
  });

  test("P6: a save in the original is dropped after the user deletes the file an unobserved move left", () => {
    const w = new World();
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
    console.log(
      "P6 after restart",
      w.ledger.identity.occupant(A, P),
      w.ledger.identity.occupant(A, Q),
    );
    // A fetches F again at P (the server still has it there).
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    const lost = w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C1 });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.syncDevices();
    console.log("P6", lost.logical, w.ledger.identity.occupant(A, P), w.ledger.log.deletes.at(-1));
    const found = checkInv7(w.state, w.ledger).map(
      (f) => `${f.invariant} ${f.clause}: ${f.message}`,
    );
    console.log("P6", found, versionLossExempt(w.state, w.ledger, lost));
    assert.ok(found.some((f) => f.includes("sha256:c2")));
  });

  test("P6c: control, no delete at Q", () => {
    const w = new World();
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.syncDevices();
    const found = checkInv7(w.state, w.ledger).map(
      (f) => `${f.invariant} ${f.clause}: ${f.message}`,
    );
    console.log("P6c", found);
    assert.ok(found.some((f) => f.includes("sha256:c2")));
  });
});
