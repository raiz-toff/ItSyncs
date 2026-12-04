/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Targets: `GhostIdentity.#deletedToCopy` (first branch) and `GhostIdentity.copyAskConcerns`
 * (first return) in ghost/identity.ts, with `copyDeleteAsk` in invariants/shared.ts; commit 23c4058
 * ("a delete queued behind a conflict copy follows the copy", decision G). `#deletedCopied` (seed
 * 793) was later added to `deleteAskFollowsCopy` only, not to these two.
 *
 * Wrong behaviour: A adopted conflict copy G at Q and has F's content at P. The user saves again
 * in the copy at Q; that edit of G goes stale and is being pushed as a second copy H. Before H is
 * acknowledged the user deletes the ORIGINAL's local file at P. That delete names F ("it deletes
 * the file it names", doc of `#deletedCopied`). The device instead sends a delete of H, the copy
 * that holds the user's newest save. G4 and the INV-3 trace accept it as "queued behind the copy".
 * In the first test only INV-11 base-content objects (bytes differ); in the second the user's save
 * in the copy has the same bytes as the original and nothing is reported.
 * Set-up note: the `stale` answer to O4 is stated directly; no other device's edit of G is modelled.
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

describe("AUDIT 23c4058: a delete of the original must not follow an unacknowledged copy of the copy", () => {
  test("P2: user deletes the original at P while a copy of the copy is unacknowledged; A deletes H", () => {
    const w = new World();
    adopted(w);
    userSave(w, Q, C4, C2);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O4"),
      kind: "edit",
      file: G,
      path: null,
      base: RG1,
      contentHash: C4,
    });
    w.decide(A, "O4", "edit", "stale", { base: RG1, hash: C4, file: G, path: Q });
    // The user deletes the ORIGINAL's local file at P (holding B's C3).
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O7"),
      kind: "conflict-copy",
      file: G,
      path: null,
      base: RG1,
      contentHash: C4,
    });
    w.commit({ op: "O7", rev: "RH1", kind: "conflict-copy", hash: C4, file: H, path: Q2 });
    w.decide(A, "O7", "conflict-copy", "conflict-copy", {
      base: RG1,
      hash: C4,
      file: G,
      path: Q,
      revisions: [rev("RH1")],
    });
    w.acknowledge(A, "O7", "conflict-copy", rev("RH1"), C4);
    const before = all(w);
    sendDelete(w, { file: H, at: Q2, base: rev("RH1"), hash: C4, revision: "RH2" });
    const found = all(w);
    console.log("P2 before", before, "after", found);
    assert.ok(found.some((f) => f.startsWith("INV-3")));
  });

  test("P2b: as P2, the copy's later save equals the original's bytes", () => {
    const w = new World();
    adopted(w);
    userSave(w, Q, C3, C2);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O4"),
      kind: "edit",
      file: G,
      path: null,
      base: RG1,
      contentHash: C3,
    });
    w.decide(A, "O4", "edit", "stale", { base: RG1, hash: C3, file: G, path: Q });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O7"),
      kind: "conflict-copy",
      file: G,
      path: null,
      base: RG1,
      contentHash: C3,
    });
    w.commit({ op: "O7", rev: "RH1", kind: "conflict-copy", hash: C3, file: H, path: Q2 });
    w.decide(A, "O7", "conflict-copy", "conflict-copy", {
      base: RG1,
      hash: C3,
      file: G,
      path: Q,
      revisions: [rev("RH1")],
    });
    w.acknowledge(A, "O7", "conflict-copy", rev("RH1"), C3);
    const before = all(w);
    sendDelete(w, { file: H, at: Q2, base: rev("RH1"), hash: C3, revision: "RH2" });
    const found = all(w);
    console.log("P2b before", before, "after", found);
    assert.ok(found.some((f) => f.startsWith("INV-3")));
  });
});
