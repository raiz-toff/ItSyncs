/**
 * Two revisions the server commits by itself, in the ledger.
 *
 * Seed 2019 (FR-038, Table E row 2): the harness changes F's plain copy on disk, a device's delete of
 * F is committed, and then the server's disk check reads the change. Its base is "the last revision
 * written to that path", which the delete is not, so the server revives F with it. Still reported:
 * other bytes, a change older than the live revision, one made after the delete's own plain-file step
 * was due and performed, one no disk check read, and a second revival from the same change.
 *
 * Seed 2687 (FR-126, FR-085): a rollback removes the revision of a whole-vault restore, and the server
 * carries the same restore out again under the same operation ID. Still reported: the first restored
 * revision still stands, and the repeated one has another operation ID or other content.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, JournalEntryKind, RevisionOrigin, Seq } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { check, E1, F, h, op, P, rev } from "./invariant-fixtures.js";

const C1 = h("one");
const C2 = h("two");
const C3 = h("three");

class Line {
  readonly ledger = new GhostLedger();
  #seq = 0n;

  commit(
    name: string,
    kind: JournalEntryKind,
    contentHash: ContentHash,
    options: { origin?: RevisionOrigin; operation?: string; judged?: boolean } = {},
  ): void {
    this.#seq += 1n;
    const operationId = op(options.operation ?? `O-${name}`);
    if (!options.judged) this.ledger.identity.seedOperation(operationId);
    this.ledger.recordCommit({
      epoch: E1,
      seq: this.#seq as Seq,
      check: check(`c-${name}`),
      kind,
      operationId,
      revisions: [
        {
          revisionId: rev(name),
          file: F,
          ordinal: 1,
          contentHash,
          path: P,
          state: kind === "delete" ? "deleted" : "live",
          origin: options.origin ?? "web",
          role: "current",
          conflictCopyOf: null,
        },
      ],
      plainChangePaths: [],
    });
  }

  disk(contentHash: ContentHash): void {
    this.ledger.recordDiskMutation({ path: P, disk: { kind: "file", contentHash } });
  }

  revived(name: string, contentHash: ContentHash): void {
    this.commit(name, "revival", contentHash, { origin: "server-disk", judged: true });
  }

  explained(name: string): boolean {
    return this.ledger.identity.explanationOf(rev(name)) !== null;
  }
}

describe("seed 2019: a disk change the server read after a delete of the file was committed", () => {
  function live(): Line {
    const l = new Line();
    l.commit("R1", "create", C1);
    l.ledger.recordPlainWrite(P);
    return l;
  }

  test("the revival with the changed bytes is explained, once", () => {
    const l = live();
    l.disk(C2);
    l.commit("RD", "delete", C1, { origin: "device" });
    l.ledger.recordDiskCheck();
    l.revived("RV", C2);
    assert.equal(l.explained("RV"), true);
    l.commit("RD2", "delete", C2, { origin: "device" });
    l.revived("RV2", C2);
    assert.equal(l.explained("RV2"), false);
  });

  test("still reported: other bytes than the harness wrote", () => {
    const l = live();
    l.disk(C2);
    l.commit("RD", "delete", C1, { origin: "device" });
    l.ledger.recordDiskCheck();
    l.revived("RV", C3);
    assert.equal(l.explained("RV"), false);
  });

  test("still reported: the change is older than the live revision the delete removed", () => {
    const l = live();
    l.disk(C2);
    l.commit("R2", "edit", C3);
    l.commit("RD", "delete", C3, { origin: "device" });
    l.ledger.recordDiskCheck();
    l.revived("RV", C2);
    assert.equal(l.explained("RV"), false);
  });

  test("still reported: the server performed a plain-file step at the path after the change", () => {
    const l = live();
    l.disk(C2);
    l.commit("RD", "delete", C1, { origin: "device" });
    l.ledger.recordPlainWrite(P);
    l.ledger.recordDiskCheck();
    l.revived("RV", C2);
    assert.equal(l.explained("RV"), false);
  });

  test("still reported: no disk check read the change", () => {
    const l = live();
    l.ledger.recordDiskCheck();
    l.disk(C2);
    l.commit("RD", "delete", C1, { origin: "device" });
    l.revived("RV", C2);
    assert.equal(l.explained("RV"), false);
  });
});

describe("seed 2687: a whole-vault restore carried out again after a rollback removed its revision", () => {
  function restored(rolledBack: boolean): Line {
    const l = new Line();
    l.commit("R1", "create", C1);
    l.commit("R2", "edit", C2);
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
    l.ledger.recordUndoPointCommitted("U1");
    l.commit("RR", "restore", C1, { origin: "restore", operation: "OR", judged: true });
    assert.equal(l.explained("RR"), true);
    if (rolledBack) {
      l.ledger.recordRollback({
        removedRevisions: [rev("RR")],
        removedHashes: [],
        removedUndoPoints: [],
      });
    }
    return l;
  }

  test("the same restore's revision again is explained", () => {
    const l = restored(true);
    l.commit("RS", "restore", C1, { origin: "restore", operation: "OR", judged: true });
    assert.equal(l.explained("RS"), true);
  });

  test("still reported: the first one was not rolled back", () => {
    const l = restored(false);
    l.commit("RS", "restore", C1, { origin: "restore", operation: "OR", judged: true });
    assert.equal(l.explained("RS"), false);
  });

  test("still reported: another operation ID", () => {
    const l = restored(true);
    l.commit("RS", "restore", C1, { origin: "restore", operation: "OS", judged: true });
    assert.equal(l.explained("RS"), false);
  });

  test("still reported: other content", () => {
    const l = restored(true);
    l.commit("RS", "restore", C3, { origin: "restore", operation: "OR", judged: true });
    assert.equal(l.explained("RS"), false);
  });
});
