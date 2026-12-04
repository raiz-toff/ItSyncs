import {
  type EpochId,
  epochIdFromBytes,
  type FileId,
  fileIdFromBytes,
  type HoldId,
  holdIdFromBytes,
  type VaultPath,
} from "../../ids.js";
import type {
  HeldItem,
  HeldItemChoice,
  HeldItemChoices,
  MissingItem,
  MissingItemChoice,
} from "../../ports/index.js";
import { sha256ContentHash } from "../../sha256.js";
import { cloneData } from "../clone.js";
import { type ConformanceHarness, type KitReport, runKit } from "./harness.js";

/** One request as the user would receive it, with the choices offered. */
export type DeliveredChoice =
  | {
      readonly kind: "single";
      readonly item: HeldItem | MissingItem;
      readonly offered: readonly (HeldItemChoice | MissingItemChoice)[];
    }
  | {
      readonly kind: "bulk";
      readonly items: readonly HeldItem[];
      readonly offered: readonly HeldItemChoice[];
    };

export interface HeldItemChoicesSubject {
  readonly choices: HeldItemChoices;
  /** Every request delivered so far, in delivery order. */
  delivered(): readonly DeliveredChoice[];
}

const filled = (value: number): Uint8Array => new Uint8Array(16).fill(value);
const EPOCH: EpochId = epochIdFromBytes(filled(9));
const FILE_A: FileId = fileIdFromBytes(filled(1));
const FILE_B: FileId = fileIdFromBytes(filled(2));
const HOLD: HoldId = holdIdFromBytes(filled(3));

function held(name: string, fileId: FileId | null = FILE_A): HeldItem {
  return Object.freeze({
    path: name as VaultPath,
    contentHash: sha256ContentHash(Uint8Array.of(name.length)),
    fileId,
    epoch: EPOCH,
  });
}

function missing(name: string, holdId: HoldId | null): MissingItem {
  return Object.freeze({ fileId: FILE_B, path: name as VaultPath, holdId });
}

/** Rules of table-h-interfaces section 5. */
export function runHeldItemChoicesConformance(
  harness: ConformanceHarness<HeldItemChoicesSubject>,
): Promise<KitReport> {
  const { assert } = harness;
  return runKit(harness, "HeldItemChoices", {
    "each request is delivered exactly once and in order": async () => {
      const subject = await harness.make();
      const first = held("a.md");
      const second = missing("b.md", null);
      subject.choices.requestChoice(first);
      subject.choices.requestChoice(second);
      subject.choices.requestBulkChoice([first]);
      subject.choices.requestChoice(first);
      subject.choices.requestChoice(first);
      const delivered = subject.delivered();
      assert.deepEqual(
        delivered.map((request) => request.kind),
        ["single", "single", "bulk", "single", "single"],
        "five requests arrive in order, a repeat included",
      );
      assert.deepEqual(delivered[0], { ...delivered[0], item: first }, "the first names a.md");
      assert.deepEqual(delivered[1], { ...delivered[1], item: second }, "the second names b.md");
    },
    "a bulk request covers exactly the items it names": async () => {
      const subject = await harness.make();
      const items = [held("a.md"), held("b.md", null), held("c.md")];
      subject.choices.requestBulkChoice(items);
      subject.choices.requestBulkChoice([]);
      const [bulk, empty] = subject.delivered();
      assert.ok(bulk?.kind === "bulk", "the request is one bulk action");
      if (bulk?.kind === "bulk") assert.deepEqual(bulk.items, items, "all three, and no others");
      assert.ok(empty?.kind === "bulk" && empty.items.length === 0, "an empty request names none");
    },
    "keep is always offered": async () => {
      const subject = await harness.make();
      subject.choices.requestChoice(held("a.md"));
      subject.choices.requestChoice(missing("b.md", null));
      subject.choices.requestChoice(missing("c.md", HOLD));
      subject.choices.requestBulkChoice([held("a.md")]);
      for (const request of subject.delivered()) {
        assert.ok(
          (request.offered as readonly string[]).includes("keep"),
          `${request.kind} offers keep`,
        );
      }
    },
    "each item offers only its own choices": async () => {
      const subject = await harness.make();
      subject.choices.requestChoice(held("a.md"));
      subject.choices.requestChoice(missing("b.md", null));
      subject.choices.requestBulkChoice([held("a.md")]);
      const [heldRequest, missingRequest, bulk] = subject.delivered();
      assert.deepEqual(
        [...(heldRequest?.offered ?? [])].sort(),
        ["keep", "remove-local-copy"],
        "a held item",
      );
      assert.deepEqual(
        [...(missingRequest?.offered ?? [])].sort(),
        ["download-again", "keep"],
        "a missing item with no hold",
      );
      assert.deepEqual([...(bulk?.offered ?? [])].sort(), ["keep", "remove-local-copy"], "bulk");
    },
    "download-again is not offered while the item's hold is unresolved": async () => {
      const subject = await harness.make();
      subject.choices.requestChoice(missing("a.md", HOLD));
      const offered = (subject.delivered()[0]?.offered ?? []) as readonly string[];
      assert.equal(offered.includes("download-again"), false, "the hold blocks the download");
    },
    "asking never changes an item": async () => {
      const subject = await harness.make();
      // The items are frozen, so an implementation that writes to one throws here.
      const heldItem = held("a.md");
      const missingItem = missing("b.md", HOLD);
      const heldBefore = cloneData(heldItem);
      const missingBefore = cloneData(missingItem);
      const list = [heldItem];
      subject.choices.requestChoice(heldItem);
      subject.choices.requestChoice(missingItem);
      subject.choices.requestBulkChoice(list);
      assert.deepEqual(heldItem, heldBefore, "the held item is unchanged");
      assert.deepEqual(missingItem, missingBefore, "the missing item is unchanged");
      // Changing the caller's list later must not rewrite what was already delivered.
      list.push(held("later.md"));
      const bulk = subject.delivered()[2];
      assert.ok(bulk?.kind === "bulk" && bulk.items.length === 1, "the delivery is a snapshot");
    },
  });
}
