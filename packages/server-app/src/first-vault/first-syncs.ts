/**
 * What the owner sees of a device's first sync (specs/008-first-vault, sections 7 and 8): while it
 * runs, how many notes and conflict copies the device has added so far and whether it is still
 * heard from; after it, what it added; and the dry run of its undo, the list of what an undo would
 * take off the server and what it would keep.
 *
 * Everything here reads. It reads the journal beside the write lane, never changes it, and never
 * reads a file's content.
 *
 * Limits of the read, until the engine records first syncs (spec 008 request E3): a device ID is
 * new at each pairing, so every entry a device made is its own, since it paired; but the end of its
 * first sync is not recorded, so "added" also counts notes the device created afterwards. The undo
 * list is exact: it names files whose every version came from the device.
 */
import type { DeviceId, FileId, JournalEntryKind, VaultId } from "@obsidockd/protocol";
import type { DeviceRecord, ManifestFacts, ManifestQuery } from "@obsidockd/server-core";
import type { ActivityRow, VersionRow } from "@obsidockd/server-store";

/** What this reads. The admin page's `JournalView` is one. */
export interface FirstSyncSource {
  deviceStates(vault: VaultId): readonly {
    readonly device: Pick<DeviceRecord, "deviceId" | "reconcileOpen" | "lastContactAt">;
  }[];
  readonly reads: {
    activity(vault: VaultId, before: bigint | null, limit: number): readonly ActivityRow[];
    seqAt(vault: VaultId, atMs: number): bigint | null;
    versions(
      vault: VaultId,
      file: string,
      before: number | null,
      limit: number,
    ): readonly VersionRow[];
  };
  readonly manifest?: (query: ManifestQuery) => ManifestFacts | Promise<ManifestFacts>;
}

/** A device the owner's records know, with the time it paired. */
export interface PairedDevice {
  readonly device: string;
  readonly connectedAtMs: number | null;
}

export type FirstSyncState =
  /** The device is in its first sync and was heard from lately. */
  | "running"
  /** In its first sync, and silent for a while: closed or offline. Not an error. */
  | "quiet"
  /** The first sync ended. Shown for a while after the device paired. */
  | "done";

export interface FirstSyncFacts {
  readonly device: string;
  readonly state: FirstSyncState;
  /** New notes the device added. */
  readonly added: number;
  /** Conflict copies its first sync made: its version of a note that differed from the server's. */
  readonly copies: number;
  readonly firstAtMs: number | null;
  readonly newestAtMs: number | null;
  /** The newest time the device was heard from, or its newest entry, whichever is later. */
  readonly heardAtMs: number | null;
  /** True when the journal was too long to count it all: the numbers are "at least". */
  readonly partial: boolean;
}

export interface UndoRow {
  readonly file: FileId;
  readonly path: string;
  /** `note`: a note the device added. `copy`: its version of a note, kept beside the original. */
  readonly kind: "note" | "copy";
}

export interface KeptRow extends UndoRow {
  /** Someone else changed it after the device added it: an undo keeps it. */
  readonly why: "changed-since";
}

export type UndoPreview =
  | {
      readonly kind: "page";
      /** Would go to the recycle bin, restorable. */
      readonly remove: readonly UndoRow[];
      /** Would stay: someone else's work is in them. */
      readonly keep: readonly KeptRow[];
      /** Files of the vault looked at on this page. */
      readonly looked: number;
      /** The vault's files in all, at the position the walk reads. */
      readonly total: number;
      readonly next: string | null;
    }
  | { readonly kind: "not-available" }
  | { readonly kind: "list-expired" };

export interface FirstSyncsOptions {
  readonly nowMs?: () => number;
  /** How long after pairing a finished first sync is still shown. */
  readonly showDoneMs?: number;
  /** Silent this long while in a first sync: "quiet". */
  readonly quietMs?: number;
  /** The most journal entries read back for one vault. */
  readonly maxEntries?: number;
}

export const SHOW_DONE_MS = 7 * 24 * 60 * 60 * 1000;
export const QUIET_MS = 2 * 60 * 1000;
export const MAX_ENTRIES = 200_000;
const ENTRY_PAGE = 500;
/** Files of the vault looked at for one page of the undo list. */
export const UNDO_PAGE = 2_000;
/** Versions read of one file at a time. */
const VERSIONS = 100;

const ADDS: ReadonlySet<JournalEntryKind> = new Set(["create", "conflict-copy"]);

/** Every version of a file, newest first. */
function allVersions(
  reads: FirstSyncSource["reads"],
  vault: VaultId,
  file: string,
): readonly VersionRow[] {
  const out: VersionRow[] = [];
  let before: number | null = null;
  for (;;) {
    const page = reads.versions(vault, file, before, VERSIONS);
    out.push(...page);
    const last = page.at(-1);
    if (page.length < VERSIONS || last === undefined) return out;
    before = last.ordinal;
  }
}

class Tally {
  added = 0;
  copies = 0;
  firstAtMs: number | null = null;
  newestAtMs: number | null = null;

  add(row: ActivityRow): void {
    if (row.kind === "conflict-copy") this.copies++;
    else this.added++;
    this.firstAtMs = this.firstAtMs === null ? row.atMs : Math.min(this.firstAtMs, row.atMs);
    this.newestAtMs = this.newestAtMs === null ? row.atMs : Math.max(this.newestAtMs, row.atMs);
  }
}

interface Counted {
  /** The newest entry counted. */
  top: bigint;
  /** Entries at or after this time are all counted, unless `partial`. */
  floorMs: number;
  partial: boolean;
  readonly byDevice: Map<string, Tally>;
}

/** The owner's read of first syncs, with a count kept between two looks so a look reads only what is new. */
export class FirstSyncs {
  readonly #source: FirstSyncSource;
  readonly #now: () => number;
  readonly #showDoneMs: number;
  readonly #quietMs: number;
  readonly #maxEntries: number;
  readonly #counted = new Map<VaultId, Counted>();

  constructor(source: FirstSyncSource, options: FirstSyncsOptions = {}) {
    this.#source = source;
    this.#now = options.nowMs ?? Date.now;
    this.#showDoneMs = options.showDoneMs ?? SHOW_DONE_MS;
    this.#quietMs = options.quietMs ?? QUIET_MS;
    this.#maxEntries = options.maxEntries ?? MAX_ENTRIES;
  }

  /** The first syncs to show for the vault: those running, and those that ended lately. */
  list(vault: VaultId, paired: readonly PairedDevice[]): readonly FirstSyncFacts[] {
    const now = this.#now();
    const pairedAt = new Map(paired.map((row) => [row.device, row.connectedAtMs]));
    const shown = this.#source.deviceStates(vault).flatMap(({ device }) => {
      const at = pairedAt.get(device.deviceId) ?? null;
      const recent = at !== null && now - at < this.#showDoneMs;
      return device.reconcileOpen || recent ? [{ device, at }] : [];
    });
    if (shown.length === 0) return [];
    const floorMs = Math.min(...shown.map(({ at }) => at ?? 0));
    const counted = this.#count(vault, floorMs);
    return shown.flatMap(({ device }) => {
      const tally = counted.byDevice.get(device.deviceId) ?? new Tally();
      const heard = [device.lastContactAt as number | null, tally.newestAtMs].filter(
        (value): value is number => value !== null,
      );
      const heardAtMs = heard.length === 0 ? null : Math.max(...heard);
      const quiet = heardAtMs === null || now - heardAtMs > this.#quietMs;
      const state: FirstSyncState = device.reconcileOpen ? (quiet ? "quiet" : "running") : "done";
      // A device that ended its first sync and added nothing has nothing to show or undo.
      if (state === "done" && tally.added + tally.copies === 0) return [];
      return [
        {
          device: device.deviceId,
          state,
          added: tally.added,
          copies: tally.copies,
          firstAtMs: tally.firstAtMs,
          newestAtMs: tally.newestAtMs,
          heardAtMs,
          partial: counted.partial,
        },
      ];
    });
  }

  /** Counts the entries that add a file, by device, from the newest back to `floorMs`. */
  #count(vault: VaultId, floorMs: number): Counted {
    const { reads } = this.#source;
    let counted = this.#counted.get(vault);
    if (counted === undefined || counted.floorMs > floorMs) {
      counted = { top: -1n, floorMs, partial: false, byDevice: new Map() };
      this.#counted.set(vault, counted);
    }
    const top = counted.top;
    let before: bigint | null = null;
    let read = 0;
    let newest: bigint | null = null;
    for (;;) {
      const rows = reads.activity(vault, before, ENTRY_PAGE);
      let ended = rows.length < ENTRY_PAGE;
      for (const row of rows) {
        if (row.seq <= top || row.atMs < counted.floorMs) {
          ended = true;
          break;
        }
        newest ??= row.seq;
        if (row.device !== null && ADDS.has(row.kind)) {
          const tally = counted.byDevice.get(row.device) ?? new Tally();
          tally.add(row);
          counted.byDevice.set(row.device, tally);
        }
        read++;
      }
      if (ended) break;
      if (read >= this.#maxEntries) {
        counted.partial = true;
        break;
      }
      before = rows.at(-1)?.seq ?? null;
    }
    if (newest !== null) counted.top = newest;
    return counted;
  }

  /**
   * One page of the undo's dry run for the device: of the vault's live files, those the device
   * added. A file whose every version is the device's own would go to the recycle bin; one that
   * someone else changed since is kept. `after` is the `next` of the page before.
   */
  async undoPreview(
    vault: VaultId,
    device: DeviceId | string,
    connectedAtMs: number | null,
    after: string | null,
    limit = UNDO_PAGE,
  ): Promise<UndoPreview> {
    const { manifest, reads } = this.#source;
    if (manifest === undefined) return { kind: "not-available" };
    const page = await manifest({
      vault,
      snapshot: null,
      pageToken: after,
      pageSize: Math.max(1, Math.min(limit, UNDO_PAGE)) as ManifestQuery["pageSize"],
    });
    if (page.kind !== "page") return { kind: "list-expired" };
    // A file whose newest change is older than the pairing was not added by the device.
    const since = connectedAtMs === null ? null : reads.seqAt(vault, connectedAtMs);
    const remove: UndoRow[] = [];
    const keep: KeptRow[] = [];
    for (const file of page.files) {
      if (since !== null && BigInt(file.lastSeq) <= since) continue;
      const versions = allVersions(reads, vault, file.file);
      const first = versions.at(-1);
      if (first === undefined || first.device !== device) continue;
      if (first.kind === null || !ADDS.has(first.kind)) continue;
      const row: UndoRow = {
        file: file.file,
        path: file.path,
        kind: first.kind === "conflict-copy" ? "copy" : "note",
      };
      const others = versions.some((version) => version.device !== device);
      if (others) keep.push({ ...row, why: "changed-since" });
      else remove.push(row);
    }
    return {
      kind: "page",
      remove,
      keep,
      looked: page.files.length,
      total: page.totalFiles,
      next: page.nextPageToken,
    };
  }
}
