import {
  type ContentHash,
  type MaybePromise,
  type RevisionId,
  revisionIdFromBytes,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultId,
} from "@obsidockd/protocol";
import { type ConformanceHarness, type KitReport, runKit } from "@obsidockd/protocol/testing";
import type { RetentionPort } from "../../ports/index.js";
import type { RetainedContent } from "../scripted-retention.js";

export interface RetentionSubject {
  readonly retention: RetentionPort;
  /** Puts content under retention in the given role. */
  addContent(vault: VaultId, content: RetainedContent): MaybePromise<void>;
  /** The next maintenance moves the floor here, unless that would lower it. */
  proposeFloor(vault: VaultId, floor: bigint): MaybePromise<void>;
  /** The owner deletes an undo point. */
  deleteUndoPoint(vault: VaultId, undoPointId: string): MaybePromise<void>;
  setQuotaReached(vault: VaultId, reached: boolean): MaybePromise<void>;
}

const VAULT: VaultId = "vault-one";
const OTHER_VAULT: VaultId = "vault-two";
const hashOf = (text: string): ContentHash => sha256ContentHash(utf8Encode(text));
const revisionOf = (value: number): RevisionId =>
  revisionIdFromBytes(new Uint8Array(16).fill(value));
/** More windows than any short-lived protection could last. */
const MANY_WINDOWS = 12;

/** The rules of table-h-interfaces section 6. */
export function runRetentionConformance(
  harness: ConformanceHarness<RetentionSubject>,
): Promise<KitReport> {
  const { assert } = harness;

  const maintain = async (subject: RetentionSubject, runs: number): Promise<void> => {
    for (let run = 0; run < runs; run++) await subject.retention.runMaintenance(VAULT);
  };

  const held = (subject: RetentionSubject, hash: ContentHash) =>
    subject.retention.contentHeld(VAULT, hash);

  return runKit(harness, "RetentionPort", {
    "unprotected content is removed, so the protections below mean something": async () => {
      const subject = await harness.make();
      await subject.addContent(VAULT, { hash: hashOf("loose"), role: "expendable" });
      assert.equal(await held(subject, hashOf("loose")), true, "held before maintenance");
      await maintain(subject, 1);
      assert.equal(await held(subject, hashOf("loose")), false, "removed by maintenance");
    },
    "pinned content stays held for one further retention window": async () => {
      const subject = await harness.make();
      const hash = hashOf("pinned");
      await subject.addContent(VAULT, { hash, role: "expendable" });
      await harness.protect(subject, { kind: "retention-pin", vault: VAULT, hash });
      await maintain(subject, 1);
      assert.equal(await held(subject, hash), true, "the window after the pin keeps it");
    },
    "a pin survives a crash": async () => {
      const subject = await harness.make();
      const hash = hashOf("pinned");
      await subject.addContent(VAULT, { hash, role: "expendable" });
      await harness.protect(subject, { kind: "retention-pin", vault: VAULT, hash });
      const reopened = await harness.crashAndReopen(subject);
      await maintain(reopened, 1);
      assert.equal(await held(reopened, hash), true, "the pin was durable");
    },
    "a pin in one vault does not protect another vault's content": async () => {
      const subject = await harness.make();
      const hash = hashOf("shared");
      await subject.addContent(VAULT, { hash, role: "expendable" });
      await subject.addContent(OTHER_VAULT, { hash, role: "expendable" });
      await harness.protect(subject, { kind: "retention-pin", vault: VAULT, hash });
      await subject.retention.runMaintenance(OTHER_VAULT);
      assert.equal(
        await subject.retention.contentHeld(OTHER_VAULT, hash),
        false,
        "the other vault",
      );
      assert.equal(await held(subject, hash), true, "the pinned vault");
    },
    "an undo point's revisions stay readable with no automatic expiry": async () => {
      const subject = await harness.make();
      const hash = hashOf("undo content");
      const revision = revisionOf(1);
      await subject.addContent(VAULT, { hash, role: "expendable", revision });
      await harness.protect(subject, {
        kind: "undo-point",
        vault: VAULT,
        undoPointId: "undo-1",
        revisions: [revision],
      });
      await maintain(subject, MANY_WINDOWS);
      assert.equal(await held(subject, hash), true, "many windows later");
      const reopened = await harness.crashAndReopen(subject);
      await maintain(reopened, MANY_WINDOWS);
      assert.equal(await held(reopened, hash), true, "and after a crash");
    },
    "reaching a quota never removes an undo point's content": async () => {
      const subject = await harness.make();
      const hash = hashOf("undo content");
      const revision = revisionOf(2);
      await subject.addContent(VAULT, { hash, role: "expendable", revision });
      await harness.protect(subject, {
        kind: "undo-point",
        vault: VAULT,
        undoPointId: "undo-2",
        revisions: [revision],
      });
      await subject.setQuotaReached(VAULT, true);
      await maintain(subject, MANY_WINDOWS);
      assert.equal(await held(subject, hash), true, "the quota does not touch it");
    },
    "deleting an undo point releases its protection": async () => {
      const subject = await harness.make();
      const hash = hashOf("undo content");
      const revision = revisionOf(3);
      await subject.addContent(VAULT, { hash, role: "expendable", revision });
      await harness.protect(subject, {
        kind: "undo-point",
        vault: VAULT,
        undoPointId: "undo-3",
        revisions: [revision],
      });
      await maintain(subject, 1);
      await subject.deleteUndoPoint(VAULT, "undo-3");
      await maintain(subject, 1);
      assert.equal(await held(subject, hash), false, "the content can now go");
    },
    "the floor never decreases within an epoch": async () => {
      const subject = await harness.make();
      await subject.proposeFloor(VAULT, 40n);
      await maintain(subject, 1);
      assert.equal(await subject.retention.floor(VAULT), toSeq(40n), "the floor rose");
      await subject.proposeFloor(VAULT, 10n);
      await maintain(subject, 1);
      assert.equal(await subject.retention.floor(VAULT), toSeq(40n), "the floor did not fall");
      const reopened = await harness.crashAndReopen(subject);
      assert.equal(await reopened.retention.floor(VAULT), toSeq(40n), "the floor survives a crash");
    },
    "retention never removes current, conflict-copy or held-delete content": async () => {
      const subject = await harness.make();
      const contents = [
        { hash: hashOf("current"), role: "current" },
        { hash: hashOf("conflict copy"), role: "conflict-copy" },
        { hash: hashOf("delete awaiting the owner"), role: "held-delete" },
      ] as const;
      for (const content of contents) await subject.addContent(VAULT, content);
      await subject.proposeFloor(VAULT, 1000n);
      await maintain(subject, MANY_WINDOWS);
      for (const { hash, role } of contents) {
        assert.equal(await held(subject, hash), true, `${role} content stays`);
      }
    },
    "a base revision a device at or above the floor may name stays": async () => {
      const subject = await harness.make();
      const atFloor = hashOf("base at the floor");
      const below = hashOf("base below the floor");
      await subject.addContent(VAULT, { hash: atFloor, role: "base", seq: toSeq(50n) });
      await subject.addContent(VAULT, { hash: below, role: "base", seq: toSeq(49n) });
      await subject.proposeFloor(VAULT, 50n);
      await maintain(subject, MANY_WINDOWS);
      assert.equal(await held(subject, atFloor), true, "a device at the floor may still name it");
      assert.equal(await held(subject, below), false, "a base below the floor may go");
    },
  });
}
