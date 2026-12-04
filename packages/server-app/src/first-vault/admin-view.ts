/**
 * The admin page's two reads of first syncs (specs/008-first-vault, sections 7 and 8), ready for
 * the admin API's route table:
 *
 * - `GET first-syncs`: the cards, for every vault: `{ firstSyncs: [FirstSyncCardFacts & { vault }] }`.
 * - `GET first-sync-list?device=…&after=…`: one page of what the device added, and what an undo
 *   would remove and keep: `{ device, remove, keep, looked, total, next }`.
 *
 * Both only read. The answers have the shape `@obsidockd/ui-admin` `FirstSyncCardFacts` and
 * `UndoPageFacts` take.
 */
import type { VaultId } from "@obsidockd/protocol";
import { BadQuery, type Query } from "../admin/views.js";
import type { ListedDevice } from "../tokens.js";
import { type FirstSyncSource, FirstSyncs } from "./first-syncs.js";

export interface FirstVaultViewOptions {
  readonly journal: FirstSyncSource;
  readonly tokens: { list(): readonly ListedDevice[] };
  /** The names the owner gave, over the names devices gave themselves. */
  readonly names: () => ReadonlyMap<string, string>;
  readonly nowMs?: () => number;
  /** Whether this server can undo a first sync (spec 008 request E4). False until it can. */
  readonly canUndo?: boolean;
}

const DEVICE = /^[A-Za-z0-9_-]{1,100}$/;
const AFTER = /^\d{1,20}\|[A-Za-z0-9_-]{0,100}$/;

export class FirstVaultView {
  readonly #options: FirstVaultViewOptions;
  readonly #syncs: FirstSyncs;

  constructor(options: FirstVaultViewOptions) {
    this.#options = options;
    this.#syncs = new FirstSyncs(
      options.journal,
      options.nowMs === undefined ? {} : { nowMs: options.nowMs },
    );
  }

  #devices(): readonly ListedDevice[] {
    return this.#options.tokens.list().filter((row) => !row.removed);
  }

  #nameOf(row: ListedDevice): string | null {
    const name = this.#options.names().get(row.device) ?? row.name;
    return name.trim() === "" ? null : name;
  }

  /** Every first sync to show, in every vault. */
  firstSyncs(): unknown {
    const devices = this.#devices();
    const byDevice = new Map(devices.map((row) => [row.device as string, row]));
    const canUndo = this.#options.canUndo ?? false;
    const rows = [...new Set(devices.map((row) => row.vault))].sort().flatMap((vault) =>
      this.#syncs
        .list(
          vault as VaultId,
          devices
            .filter((row) => row.vault === vault)
            .map((row) => ({ device: row.device, connectedAtMs: row.pairedAtMs })),
        )
        .map((facts) => {
          const row = byDevice.get(facts.device);
          return {
            ...facts,
            vault,
            name: row === undefined ? null : this.#nameOf(row),
            canUndo,
          };
        }),
    );
    return { firstSyncs: rows };
  }

  /** One page of what a device added, and what its undo would do. */
  async firstSyncList(query: Query): Promise<unknown> {
    const device = query.get("device");
    const after = query.get("after") ?? null;
    if (device === undefined || !DEVICE.test(device)) throw new BadQuery("device");
    if (after !== null && !AFTER.test(after)) throw new BadQuery("after");
    const row = this.#devices().find((listed) => listed.device === device);
    if (row === undefined) throw new BadQuery("device");
    const page = await this.#syncs.undoPreview(
      row.vault as VaultId,
      row.device,
      row.pairedAtMs,
      after,
    );
    if (page.kind !== "page") return { device, kind: page.kind };
    return {
      device,
      kind: "page",
      remove: page.remove.map(({ path, kind }) => ({ path, kind })),
      keep: page.keep.map(({ path, kind, why }) => ({ path, kind, why })),
      looked: page.looked,
      total: page.total,
      next: page.next,
    };
  }
}
