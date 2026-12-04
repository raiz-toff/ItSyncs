/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Targets: `copyDeleteAsk` (invariants/shared.ts, the `behind` lookup) with
 * `GhostIdentity.copyAskConcerns`, and `GhostIdentity.#deletedToCopy` (first branch), as left by
 * commits 26dce1d (a user delete follows a conflict copy only when it deleted the copied content)
 * and fafd23a (`copyAskConcerns`: `if (logical === this.canonical(copied.logical)) return true`).
 * 26dce1d put the "deleted the copied content" test (`#deletedCopied`) into
 * `deleteAskFollowsCopy`, which stops such a delete from explaining a delete of the ORIGINAL. The
 * two lookups that let a delete explain a delete of the COPY were left matching by logical file
 * and timing only.
 *
 * Wrong behaviour, in plain words (the mirror of seed 793): device A holds two local files of one
 * logical file: notes/a.md (server file F, fetched again after the first conflict) and its adopted
 * copy notes/a-copy.md (server file G). The user saves the copy again; that save is stale and is
 * sent as a second conflict copy H. Before H is acknowledged the user deletes notes/a.md, the
 * ORIGINAL, and leaves the copy alone. The device then sends a delete of H, the file holding the
 * user's newest save, which the user never deleted. INV-3 says nothing at the send (G4) or at the
 * commit (trace). INV-11 notices only when the bytes differ; when the copy's save equals the
 * original's bytes nothing is reported.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const H = file("H");
const COPY = path("notes/a-copy.md");
const COPY2 = path("notes/a-copy-copy.md");

function save(w: World, at: typeof P, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

/** A's edit of F with C2 ends as conflict copy G at COPY, and the local file moves there. */
function firstCopy(w: World): void {
  save(w, P, C2, C1);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("O2"),
    contentHash: C2,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O2"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O2", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O2", "conflict-copy", "conflict-copy", {
    base: R1,
    hash: C2,
    revisions: [rev("RG")],
  });
  w.acknowledge(A, "O2", "conflict-copy", rev("RG"), C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: C2 });
}

function sendDelete(
  w: World,
  id: string,
  target: typeof F,
  at: typeof P,
  base: string,
  revName: string,
  hash: ContentHash,
): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: target,
    path: at,
    base: rev(base),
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
    base: rev(base),
    file: target,
    path: at,
    revisions: [rev(revName)],
  });
}

/**
 * After the first copy A fetches F again at P. The user saves the copy again with `second`, which
 * is queued as an edit of G; the user deletes the ORIGINAL at P only; the save ends as copy H.
 */
function originalDeletedBehindSecondCopy(w: World, second: ContentHash): void {
  firstCopy(w);
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  save(w, COPY, second, C2);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("O3"),
    contentHash: second,
    target: { file: G },
  });
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: rev("RG"),
    contentHash: second,
  });
  w.commit({ op: "O3", rev: "RH", kind: "conflict-copy", hash: second, file: H, path: COPY2 });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", {
    base: rev("RG"),
    hash: second,
    revisions: [rev("RH")],
  });
  w.acknowledge(A, "O3", "conflict-copy", rev("RH"), second);
}

function findings(w: World): string[] {
  return [
    ...w.ledger.identity.findings.map((f) => `${f.invariant} ${f.clause}`),
    ...checkInv3(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`),
    ...checkInv11(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`),
  ];
}

const inv3 = (all: readonly string[]): string[] => all.filter((f) => f.startsWith("INV-3"));

describe("AUDIT: the user deletes the original's local file, the device deletes the second copy H", () => {
  test("control: the right delete, of F, is accepted", () => {
    const w = new World();
    originalDeletedBehindSecondCopy(w, C3);
    sendDelete(w, "O5", F, P, "R1", "R2", C1);
    assert.deepEqual(findings(w), []);
  });

  test("control: with no user delete at all, a delete of H is reported", () => {
    const w = new World();
    firstCopy(w);
    save(w, COPY, C3, C2);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O3"),
      kind: "conflict-copy",
      file: G,
      path: null,
      base: rev("RG"),
      contentHash: C3,
    });
    w.commit({ op: "O3", rev: "RH", kind: "conflict-copy", hash: C3, file: H, path: COPY2 });
    w.decide(A, "O3", "conflict-copy", "conflict-copy", {
      base: rev("RG"),
      hash: C3,
      revisions: [rev("RH")],
    });
    w.acknowledge(A, "O3", "conflict-copy", rev("RH"), C3);
    sendDelete(w, "O5", H, COPY2, "RH", "RH2", C3);
    assert.deepEqual(inv3(findings(w)), ["INV-3 G4:unrequested-delete", "INV-3 untraced-delete"]);
  });

  test("EXPECTED TO FAIL: H holds the user's newest save C3; only INV-11 speaks, INV-3 is silent", () => {
    const w = new World();
    originalDeletedBehindSecondCopy(w, C3);
    sendDelete(w, "O5", H, COPY2, "RH", "RH2", C3);
    const all = findings(w);
    assert.ok(inv3(all).length > 0, `expected an INV-3 finding, got ${JSON.stringify(all)}`);
  });

  test("EXPECTED TO FAIL: the copy's save has the original's bytes: nothing at all is reported", () => {
    const w = new World();
    originalDeletedBehindSecondCopy(w, C1);
    sendDelete(w, "O5", H, COPY2, "RH", "RH2", C1);
    const all = findings(w);
    assert.ok(inv3(all).length > 0, `expected an INV-3 finding, got ${JSON.stringify(all)}`);
  });
});
