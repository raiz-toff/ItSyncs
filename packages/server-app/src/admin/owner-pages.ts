/**
 * What the admin page shows and does beyond the first lists (spec 007): the space a vault takes, its
 * deleted files with their restore, and keeping one side of a conflict.
 *
 * Every change here is one the core already has, sent through the write lane: a restore is the owner
 * action `restore-file`, and a conflict is settled by a change of the page (`webChange`). Each names
 * the version the page showed, so a file that changed since is never written over.
 */
import { isRevisionId, type RevisionId, type VaultId, type VaultPath } from "@obsidockd/protocol";
import type { ActionResult } from "@obsidockd/server-core";
import { DELETED_SORTS, type DeletedSort } from "@obsidockd/server-store";
import { type AppConfig, isVaultName } from "../config.js";
import type { ServerDriver } from "../driver.js";
import type { Logger } from "../log.js";
import { bad, type Outcome, type OwnerCalls } from "../owner-calls.js";
import type { JournalView } from "../storage.js";
import { diskFacts } from "./disk-level.js";
import { BadQuery, MAX_PAGE, type Query } from "./views.js";

/** So many files are restored with one request. The page sends more in turns. */
export const MOST_RESTORED = 40;
/** A copy larger than this is not made the file by the page: its bytes pass through memory. */
export const MOST_KEPT_BYTES = 32 * 1024 * 1024;
const MAX_FIND = 200;

export interface OwnerPagesOptions {
  readonly config: AppConfig;
  readonly driver: () => ServerDriver;
  readonly calls: OwnerCalls;
  readonly journal: JournalView;
  readonly log: Logger;
  /** The name the owner sees for a device, or null. */
  readonly nameOf: (device: string) => string | null;
}

type Body = Record<string, unknown>;

const ok = (body: unknown): Outcome => ({ status: 200, body });
const no = (reason: string): Outcome => ok({ kind: "refused", reason });

export class OwnerPages {
  readonly #options: OwnerPagesOptions;

  constructor(options: OwnerPagesOptions) {
    this.#options = options;
  }

  #vault(value: unknown): VaultId | null {
    return isVaultName(value) && this.#options.config.vaults.includes(value) ? value : null;
  }

  /** What each vault keeps, and the space of the disk. */
  storage(): unknown {
    const { config, journal } = this.#options;
    return {
      vaults: config.vaults.map((vault) => journal.reads.storage(vault)),
      disk: diskFacts(journal.disk()),
    };
  }

  /** One page of a vault's deleted files. */
  deleted(query: Query): unknown {
    const { config, journal, driver, nameOf } = this.#options;
    const vault = this.#vault(query.get("vault") ?? config.vaults[0]);
    if (vault === null) throw new BadQuery("vault");
    const find = query.get("find") ?? "";
    if (find.length > MAX_FIND) throw new BadQuery("find");
    const sort = DELETED_SORTS.find((known) => known === (query.get("sort") ?? "newest"));
    if (sort === undefined) throw new BadQuery("sort");
    const after = query.get("after") ?? "0";
    if (!/^\d{1,9}$/.test(after)) throw new BadQuery("after");
    const offset = Number(after);
    const rows = journal.reads.deletedFiles(
      vault,
      find,
      sort satisfies DeletedSort,
      offset,
      MAX_PAGE + 1,
    );
    const shown = rows.slice(0, MAX_PAGE);
    return {
      vault,
      total: journal.reads.deletedCount(vault, find),
      serving: driver().phase().kind === "serving",
      files: shown.map((row) => ({
        id: row.file,
        path: row.path,
        /** What a restore names as the version the owner saw. */
        base: row.latest,
        deletedAt: row.deletedAtMs,
        origin: row.origin,
        device: row.device,
        deviceName: row.device === null ? null : nameOf(row.device),
        size: row.size,
        restorable: row.content !== null && row.contentKept,
      })),
      next: rows.length > MAX_PAGE ? `${offset + MAX_PAGE}` : null,
    };
  }

  /**
   * Puts deleted files back, one after another. Each comes back where it was, or under another name
   * when another file has that place by now. One answer for each file, and none is rounded up.
   */
  async restoreDeleted(body: Body): Promise<Outcome> {
    const vault = this.#vault(body.vault);
    if (vault === null) return bad("unknown-vault");
    const { files } = body;
    if (!Array.isArray(files) || files.length === 0 || files.length > MOST_RESTORED) {
      return bad("malformed");
    }
    const asked: { readonly file: string; readonly base: RevisionId }[] = [];
    for (const item of files as readonly unknown[]) {
      const { file, base } = (typeof item === "object" && item !== null ? item : {}) as Body;
      const isFile = typeof file === "string" && file !== "" && file.length <= 100;
      if (!isFile || !isRevisionId(base)) return bad("malformed");
      asked.push({ file, base });
    }
    const results: unknown[] = [];
    let restored = 0;
    for (const { file, base } of asked) {
      const result = await this.#restoreOne(vault, file, base);
      if (result.kind !== "not-restored") restored += 1;
      results.push({ file, ...result });
    }
    this.#options.log.info("deleted-restored", { vault, count: restored, files: asked.length });
    return ok({ results });
  }

  async #restoreOne(
    vault: VaultId,
    file: string,
    base: RevisionId,
  ): Promise<
    | { readonly kind: "restored"; readonly path: string }
    | { readonly kind: "restored-elsewhere"; readonly path: string; readonly restoredAs: string }
    | { readonly kind: "not-restored"; readonly path: string | null; readonly reason: string }
  > {
    const { reads } = this.#options.journal;
    const known = reads.file(vault, file);
    const not = (reason: string) =>
      ({ kind: "not-restored", path: known?.path ?? null, reason }) as const;
    if (known === null) return not("unknown-target");
    if (!known.deleted) return not("not-deleted");
    // The delete the page showed is the newest version, or the file was changed since.
    if (known.latest !== base) return not("not-committed");
    const content = reads.versions(vault, file, null, 50).find((version) => !version.deleted);
    if (content === undefined || !content.contentKept) return not("content-unavailable");
    const outcome = await this.#options.calls.ownerAction({
      action: "restore-file",
      vault,
      target: content.revision,
      base,
    });
    if (outcome.status === 503) return not("not-started");
    const answer = outcome.body as ActionResult | { readonly error?: string };
    if (!("kind" in answer)) return not(answer.error ?? "malformed");
    if (answer.kind === "refused") return not(answer.reason);
    const came = answer.outcome === "revived" || answer.outcome === "committed";
    const now = answer.result.currentPath;
    if (!came || now === undefined) return not("not-committed");
    return now === content.path
      ? { kind: "restored", path: content.path }
      : { kind: "restored-elsewhere", path: content.path, restoredAs: now };
  }

  /**
   * Keeps one side of a conflict. Keeping the file deletes the conflict copy. Keeping the copy first
   * makes its content the file's newest version, then deletes the copy. What is not kept stays in
   * the history. Nothing is done when either file changed since the page showed it.
   */
  async keep(side: "server" | "copy", body: Body): Promise<Outcome> {
    const { config, journal, driver, log } = this.#options;
    const { id, server, copy } = body;
    const isId = typeof id === "string" && id !== "" && id.length <= 100;
    if (!isId || !isRevisionId(server) || !isRevisionId(copy)) return bad("malformed");
    const { reads } = journal;
    const vault = config.vaults.find((name) => reads.conflict(name, id) !== null);
    const found = vault === undefined ? null : reads.conflict(vault, id);
    if (vault === undefined || found === null) return no("unknown-target");
    if (found.of.latest !== server || found.copy.latest !== copy) return no("not-committed");
    const said = (result: string): void =>
      log.info("conflict-kept", { vault, route: `keep-${side}`, result });
    if (side === "copy") {
      const version = reads.version(vault, found.copy.latest);
      if (version === null) return no("unknown-target");
      if (version.size > MOST_KEPT_BYTES) return no("too-large");
      const content = journal.content(version);
      if (content === null) return no("content-unavailable");
      const edited = await driver().webChange({
        origin: "web",
        action: "edit",
        vault,
        path: found.of.path as VaultPath,
        base: found.of.latest,
        content,
      });
      if (edited === null) return { status: 503, body: { error: "not-started" } };
      if (edited.kind === "refused") return no(edited.reason);
      // "Already there" as the file itself: the two were the same. As a copy: the file had changed.
      const taken =
        edited.outcome === "committed" ||
        (edited.outcome === "already-present" && edited.result.copy === undefined);
      if (!taken) {
        said("file-changed");
        return no("not-committed");
      }
    }
    const removed = await driver().webChange({
      origin: "web",
      action: "delete",
      vault,
      path: found.copy.path as VaultPath,
      base: found.copy.latest,
    });
    const outcome =
      removed === null ? "not-started" : removed.kind === "done" ? removed.outcome : removed.reason;
    said(`${outcome}`);
    if (removed?.kind === "done" && (outcome === "committed" || outcome === "delete-held")) {
      return ok({ kind: "done", outcome });
    }
    // Keeping the file changed nothing so far. Keeping the copy already gave the file its content.
    if (side === "server") {
      if (removed === null) return { status: 503, body: { error: "not-started" } };
      return no(removed.kind === "refused" ? removed.reason : "not-committed");
    }
    return ok({ kind: "done", outcome: "copy-not-deleted" });
  }
}

/**
 * Backup and export, as the data-safety functions offer them to the page (spec 003). A server
 * without them has none of this, and the page then shows the steps that work by hand.
 */
export interface DataHook {
  /** Makes a complete backup now, at the server's usual place. Rejects when it was not made. */
  backupNow(): Promise<{ readonly place: string; readonly files: number; readonly bytes: number }>;
  /** Writes a vault as plain files, with every kept version. Rejects when it was not made. */
  exportVault(
    vault: VaultId,
  ): Promise<{ readonly place: string; readonly files: number; readonly bytes: number }>;
}

/** What the page may ask for beyond the first lists. The page shows no button for another. */
export function offersOf(data: DataHook | null, canManage = true): readonly string[] {
  return [
    "storage",
    "deleted-files",
    "keep-server",
    "keep-copy",
    ...(canManage ? ["create-vault", "rename-vault", "server-address"] : []),
    ...(data === null ? [] : ["backup-now", "export-vault"]),
  ];
}
