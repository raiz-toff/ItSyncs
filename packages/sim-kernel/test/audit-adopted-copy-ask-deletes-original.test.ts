/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Targets: `traceDeviceOperation` (invariants/shared.ts, the `action` and `movedOut` lookups) and
 * `GhostLedger.userAskedToDelete` (ghost/ledger.ts), as left by commits 5c0963f (a user move of an
 * adopted conflict copy out of the synced set explains the delete of the copy's file) and b73792d /
 * 26dce1d (a user delete of an adopted conflict copy). Those commits let the user's delete, or move
 * out, of the ADOPTED COPY's local file explain a delete of the copy's server file G. They did not
 * stop the same ask from explaining a delete of the ORIGINAL's server file F: the ledger keeps the
 * adopted copy's local file under the original's logical file, and both lookups match by logical
 * file only, never by which of the two local files the user removed.
 *
 * Wrong behaviour, in plain words: after a conflict, device A holds two local files of one logical
 * file: notes/a.md (server file F) and notes/a-copy.md (its adopted conflict copy, server file G).
 * The user deletes notes/a-copy.md, or moves it out of the synced set. The device sends a delete of
 * F, the file at notes/a.md, which the user never deleted. INV-3 (G4:unrequested-delete at the
 * send, untraced-delete at the commit) says nothing. INV-11 notices only when the two files hold
 * different bytes; when the user first made notes/a.md equal to the copy (the usual way to resolve
 * a conflict before deleting the copy), nothing at all is reported.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, FileId, RevisionId, VaultPath } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const OUT = path("daily/a.md");
const RG1 = rev("RG1");

/** A's C2 ends as copy G at Q; A moves its file there and fetches F's current C3 at P. */
function adopted(w: World): void {
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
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
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
}

/** A's delete of `target`, sent and committed. */
function sendDelete(
  w: World,
  id: string,
  target: FileId,
  at: VaultPath,
  base: RevisionId,
  revName: string,
  hash: ContentHash,
): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: target,
    path: at,
    base,
    contentHash: null,
  });
  w.commit({
    op: id,
    rev: revName,
    kind: "delete",
    hash,
    file: target,
    path: at,
    state: "deleted",
  });
  w.decide(A, id, "delete", "committed", {
    base,
    file: target,
    path: at,
    revisions: [rev(revName)],
  });
}

function findings(w: World): string[] {
  return [
    ...w.ledger.identity.findings.map((f) => `${f.invariant} ${f.clause}`),
    ...checkInv3(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`),
    ...checkInv11(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`),
  ];
}

const inv3 = (all: readonly string[]): string[] => all.filter((f) => f.startsWith("INV-3"));

describe("AUDIT: the user removes the adopted copy's local file, the device deletes the original F", () => {
  test("control: with no user delete at all, a delete of F is reported", () => {
    const w = new World();
    adopted(w);
    sendDelete(w, "O5", F, P, rev("R2"), "R3", C3);
    assert.deepEqual(inv3(findings(w)), ["INV-3 G4:unrequested-delete", "INV-3 untraced-delete"]);
  });

  test("control: the right delete, of the copy's file G, is accepted", () => {
    const w = new World();
    adopted(w);
    w.edit(A, "O6", "R3", C2, rev("R2"), C3);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    sendDelete(w, "O5", G, Q, RG1, "RG2", C2);
    assert.deepEqual(findings(w), []);
  });

  test("EXPECTED TO FAIL: user deletes the copy at Q (same bytes as F by then); device deletes F", () => {
    const w = new World();
    adopted(w);
    // The user resolves the conflict by hand: notes/a.md gets the copy's text, sent and acknowledged.
    w.edit(A, "O6", "R3", C2, rev("R2"), C3);
    // Then deletes the now redundant copy. Nothing is ever done to notes/a.md.
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    sendDelete(w, "O5", F, P, rev("R3"), "R4", C2);
    const all = findings(w);
    assert.ok(inv3(all).length > 0, `expected an INV-3 finding, got ${JSON.stringify(all)}`);
  });

  test("EXPECTED TO FAIL: user moves the copy at Q out of the synced set; device deletes F", () => {
    const w = new World();
    adopted(w);
    w.edit(A, "O6", "R3", C2, rev("R2"), C3);
    w.ledger.recordUserMove({
      device: A,
      fromPath: Q,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C2,
    });
    sendDelete(w, "O5", F, P, rev("R3"), "R4", C2);
    const all = findings(w);
    assert.ok(inv3(all).length > 0, `expected an INV-3 finding, got ${JSON.stringify(all)}`);
  });

  test("EXPECTED TO FAIL: the same with different bytes in the two files: only INV-11 speaks, INV-3 is silent", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    sendDelete(w, "O5", F, P, rev("R2"), "R3", C3);
    const all = findings(w);
    assert.ok(inv3(all).length > 0, `expected an INV-3 finding, got ${JSON.stringify(all)}`);
  });
});
