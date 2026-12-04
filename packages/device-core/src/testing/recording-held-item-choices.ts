import type {
  HeldItem,
  HeldItemChoice,
  HeldItemChoices,
  MissingItem,
  MissingItemChoice,
} from "@obsidockd/protocol";
import { cloneData, type DeliveredChoice } from "@obsidockd/protocol/testing";

const HELD_CHOICES: readonly HeldItemChoice[] = ["keep", "remove-local-copy"];

function isMissing(item: HeldItem | MissingItem): item is MissingItem {
  return "holdId" in item;
}

function offeredFor(item: HeldItem | MissingItem): readonly (HeldItemChoice | MissingItemChoice)[] {
  if (!isMissing(item)) return HELD_CHOICES;
  return item.holdId === null ? ["keep", "download-again"] : ["keep"];
}

/** The `HeldItemChoices` double: it records each request and what the user would be offered. */
export class RecordingHeldItemChoices implements HeldItemChoices {
  readonly #delivered: DeliveredChoice[] = [];

  requestChoice(item: HeldItem | MissingItem): void {
    this.#delivered.push({ kind: "single", item: cloneData(item), offered: offeredFor(item) });
  }

  requestBulkChoice(items: readonly HeldItem[]): void {
    this.#delivered.push({ kind: "bulk", items: cloneData([...items]), offered: HELD_CHOICES });
  }

  delivered(): readonly DeliveredChoice[] {
    return [...this.#delivered];
  }
}
