/**
 * What was last served, in a database of its own beside the journal's, so that restoring the journal
 * alone cannot take it along (FR-082, table-h-interfaces section 8).
 */
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { EpochId, HistoryCheck, Seq, VaultId } from "@obsidockd/protocol";
import type {
  RestoreEvidencePort,
  ServedState,
  ServerStore,
  StartupReport,
} from "@obsidockd/server-core";
import { JournalDatabase, SMALL_PAGE, type Write } from "./database.js";
import { JournalUnusableError } from "./errors.js";
import { runSteps, type SchemaSteps, versionOf } from "./schema-steps.js";

export const EVIDENCE_AREA = "evidence";
export const EVIDENCE_FILE = "served.sqlite";
export const EVIDENCE_VERSION = 1;

type ServedVault = ServedState["vaults"][number] & { readonly epoch: EpochId };

/** The step from each older version to the next. There is none yet. */
export const EVIDENCE_STEPS: SchemaSteps = {};

function prepare(write: Write): void {
  const version = versionOf(write);
  if (version === EVIDENCE_VERSION) return;
  if (version > EVIDENCE_VERSION) {
    throw new JournalUnusableError(
      `the restore evidence was written by a newer version (${version}, this server knows ${EVIDENCE_VERSION})`,
    );
  }
  if (version !== 0) {
    runSteps(write, EVIDENCE_STEPS, EVIDENCE_VERSION);
    return;
  }
  write.run(
    `CREATE TABLE served (
       vault TEXT PRIMARY KEY NOT NULL,
       epoch TEXT NOT NULL,
       head INTEGER NOT NULL,
       head_check TEXT NOT NULL
     )`,
  );
  write.run(`PRAGMA user_version = ${EVIDENCE_VERSION}`);
}

/** Opened after the store, whose lock covers the whole data directory. */
export class FileEvidence implements RestoreEvidencePort {
  readonly #database: JournalDatabase;
  readonly #store: Pick<ServerStore, "loadBoot">;
  readonly #served = new Map<VaultId, ServedVault>();

  constructor(directory: string, store: Pick<ServerStore, "loadBoot">) {
    const area = path.join(directory, EVIDENCE_AREA);
    mkdirSync(area, { recursive: true });
    chmodSync(area, 0o700);
    try {
      this.#database = JournalDatabase.open(
        path.join(area, EVIDENCE_FILE),
        prepare,
        () => {},
        SMALL_PAGE,
      );
    } catch (error) {
      if (!(error instanceof JournalUnusableError)) throw error;
      throw new JournalUnusableError(
        `the restore evidence in ${area} cannot be used: ${error.message}`,
        error,
      );
    }
    this.#store = store;
    for (const row of this.#database.read.all("SELECT * FROM served")) {
      const vault = row.vault as VaultId;
      this.#served.set(vault, {
        vault,
        epoch: row.epoch as EpochId,
        head: row.head as Seq,
        headCheck: row.head_check as HistoryCheck,
      });
    }
  }

  async startupCheck(): Promise<StartupReport> {
    const boot = await this.#store.loadBoot();
    for (const served of this.#served.values()) {
      const vault = boot.vaults.find((known) => known.vaultId === served.vault);
      const behind = vault === undefined || vault.head < served.head;
      const differs = vault?.head === served.head && vault.headCheck !== served.headCheck;
      if (behind || differs) return { kind: "journal-behind" };
    }
    return { kind: "ok" };
  }

  recordServed(state: ServedState): void {
    const changed = state.vaults
      .map((vault) => ({ ...vault, epoch: state.epoch }))
      .filter((vault) => {
        const known = this.#served.get(vault.vault);
        return (
          known === undefined ||
          known.epoch !== vault.epoch ||
          known.head !== vault.head ||
          known.headCheck !== vault.headCheck
        );
      });
    if (changed.length === 0) return;
    this.#database.transaction((write) => {
      for (const vault of changed) put(write, vault);
    });
    for (const vault of changed) this.#served.set(vault.vault, vault);
  }

  acceptJournal(state: ServedState): void {
    const accepted = state.vaults.map((vault) => ({ ...vault, epoch: state.epoch }));
    this.#database.transaction((write) => {
      write.run("DELETE FROM served");
      for (const vault of accepted) put(write, vault);
    });
    this.#served.clear();
    for (const vault of accepted) this.#served.set(vault.vault, vault);
  }

  /** No volume is checked yet, so there is none to adopt. */
  adoptVolume(): void {}

  close(): void {
    this.#database.close();
  }
}

function put(write: Write, vault: ServedVault): void {
  write.run(
    `INSERT INTO served (vault, epoch, head, head_check) VALUES (?, ?, ?, ?)
     ON CONFLICT (vault) DO UPDATE SET
       epoch = excluded.epoch, head = excluded.head, head_check = excluded.head_check`,
    vault.vault,
    vault.epoch,
    vault.head,
    vault.headCheck,
  );
}
