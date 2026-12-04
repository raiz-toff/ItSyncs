/**
 * What the device tells of the seen map and the stamps it keeps (data-model 3.11). An observer is
 * given through the device's configuration. It decides nothing.
 */
import type {
  DeviceStoreSnapshot,
  FileId,
  LocalId,
  OperationId,
  SelectiveSyncRules,
  VaultPath,
} from "@obsidockd/protocol";
import type { EventNumber, SeenEvent, Stamp } from "./seen-map.js";

/** A file the device's rows name, or a file they do not know (`new`). */
export type Named =
  | { readonly kind: "file"; readonly file: FileId }
  | { readonly kind: "queued"; readonly operationId: OperationId }
  | { readonly kind: "new" };

/** The rules the device had for certain, or that it had not read them since they changed. */
export type RulesVersion = number | "unread";

export interface StampedEvent {
  readonly n: EventNumber;
  readonly event: SeenEvent;
  readonly stamp: Stamp;
  readonly rules: RulesVersion;
  /** The file today's code fixed at arrival for a rename (`subjectOnArrival`), if it could. */
  readonly today: Named | null;
  /** What the stamp's local file is to the rows now. */
  readonly names: Named | null;
}

/** One event processed: what today's code recorded, and what the stamp says. */
export interface Decision {
  readonly site: "save" | "save-read" | "delete" | "rename" | "echo" | "step-found-gone";
  readonly n: EventNumber | null;
  readonly event: SeenEvent;
  readonly stamp: Stamp | null;
  readonly rules: RulesVersion | null;
  /** The files today's code recorded it for. `new` is a file of its own. */
  readonly today: readonly Named[];
  /** The files the stamp says it is about, as far as anything is to be recorded for them. */
  readonly says: readonly Named[];
  readonly locals: readonly LocalId[];
  readonly same: boolean;
  /** Why, in a word: what today's code did beside the files, and what the stamp's rules said. */
  readonly todayNote: string;
  readonly saysNote: string;
  readonly present: boolean | null;
  /** For a save: where the stamp's file stands now, and is to be read. */
  readonly at: VaultPath | null;
  /** The device's rows as the decision was taken. */
  readonly rows: DeviceStoreSnapshot;
}

/** A lookup by path at a call site: whose the path is. */
export interface Asked {
  readonly site: string;
  readonly path: VaultPath;
  readonly today: Named | null;
  readonly seen: Named | null;
  readonly local: LocalId | null;
  readonly rows: DeviceStoreSnapshot;
  /** Events at the path still wait, so the map is ahead of the rows. */
  readonly waiting: boolean;
}

export interface IdentityObserver {
  stamped(event: StampedEvent): void;
  resolved(n: EventNumber, stamp: Stamp): void;
  decided(decision: Decision): void;
  asked(asked: Asked): void;
  /** The rules a version stands for, as they are read. */
  rules(version: number, rules: SelectiveSyncRules): void;
}

/** What a vault event carries from its arrival on. */
export interface EventMark {
  readonly n: EventNumber;
  readonly stamp: Stamp;
  readonly rules: RulesVersion;
  /** Received before this run's first listing, which may show the map wrong (rule 31). */
  readonly gap?: true;
}
