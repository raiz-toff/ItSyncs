/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Targets: `GhostLedger.userAskedToDelete` (ghost/ledger.ts, used by `#judgeSent` case "delete" in
 * ghost/identity.ts) and `traceDeviceOperation` (invariants/shared.ts), as left by commit c651e1f
 * ("a user delete of an acknowledged conflict copy at its path deletes the copy") on top of 23c4058.
 *
 * Wrong behaviour: A's edit ended as conflict copy G at Q; A adopted it (its local file moved to
 * Q) and fetched F's current content at P. The user deletes the COPY at Q. The device sends a
 * delete of the ORIGINAL file F at P, which the user never touched. The ledger keeps the adopted
 * copy under F's logical file, and a delete ask is keyed by logical file only, so the user's delete
 * at Q is taken as an ask to delete F: no G4:unrequested-delete, no INV-3 untraced-delete.
 * In the first test only INV-11 base-content objects, because F's bytes differ from the copy's.
 * In the second test F's current bytes happen to equal the copy's (B saved the same text), and
 * nothing at all is reported.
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
// Part of the shared helper block; this file's two cases do not use them.
void [H, Q2];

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
void userSave;

function all(w: World): string[] {
  return [
    ...w.ledger.identity.findings.map((f) => `${f.invariant} ${f.clause}`),
    ...checkInv3(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`),
    ...checkInv11(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}: ${f.message}`),
  ];
}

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

describe("AUDIT c651e1f: a delete of the adopted copy must not explain a delete of the original", () => {
  test("P1: user deletes the adopted copy at Q, A deletes the ORIGINAL F instead", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    sendDelete(w, { file: F, at: P, base: rev("R2"), hash: C3, revision: "R3" });
    const found = all(w);
    console.log("P1", found);
    assert.ok(found.some((f) => f.startsWith("INV-3")));
  });

  test("P1b: the same, and F's current bytes happen to equal the copy's", () => {
    const w = new World();
    adopted(w);
    // B saves the same bytes A's copy holds into F: R3 = C2.
    w.ledger.recordUserSave({
      device: B,
      path: P,
      contentHash: C2,
      derivedFromHash: C3,
      priorLocalHash: C3,
    });
    w.ledger.recordVaultRead({ device: B, path: P, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OB2"),
      kind: "edit",
      file: F,
      path: P,
      base: rev("R2"),
      contentHash: C2,
    });
    w.commit({ op: "OB2", rev: "R3", kind: "edit", hash: C2 });
    w.decide(B, "OB2", "edit", "committed", { base: rev("R2"), hash: C2, revisions: [rev("R3")] });
    w.acknowledge(B, "OB2", "committed", rev("R3"), C2);
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R3"), path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C2 });
    const before = all(w);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    sendDelete(w, { file: F, at: P, base: rev("R3"), hash: C2, revision: "R4" });
    const found = all(w);
    console.log("P1b before", before, "after", found);
    assert.ok(found.some((f) => f.startsWith("INV-3")));
  });
});
