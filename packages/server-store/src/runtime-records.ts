/**
 * What the runtime around the core must remember: device tokens, pairing codes, the delete guard's
 * counts and answers, and owner alerts. They are in the journal's database, so a backup holds them
 * with the journal they belong to. Every change is flushed before the call returns.
 */
import type { DeviceId, EpochId, HoldId, LineageId, VaultId } from "@obsidockd/protocol";
import type { OwnerAlert } from "@obsidockd/server-core";
import { decodeRecord, encodeRecord } from "./codec.js";
import type { JournalDatabase, Row } from "./database.js";

export interface TokenRecord {
  readonly device: DeviceId;
  readonly vault: VaultId;
  /** The SHA-256 of the token. The token itself is kept nowhere. */
  readonly hash: Uint8Array;
  readonly issuedUnderEpoch: EpochId;
  readonly revoked: boolean;
  readonly name: string;
  readonly platform: string;
  readonly pluginVersion: string;
  readonly pairedAtMs: number;
}

export interface PairingRecord {
  readonly id: number;
  readonly vault: VaultId;
  readonly deviceName: string | null;
  readonly longHash: Uint8Array;
  readonly shortHash: Uint8Array;
  readonly expiresAtMs: number;
  readonly wrongTries: number;
  readonly used: boolean;
}

/** The answer a delete got, for the life of the server. */
export interface GuardedDelete {
  readonly name: string;
  readonly vault: VaultId;
  readonly device: string;
  readonly atMs: number;
  /** Null when the delete was let through. */
  readonly hold: HoldId | null;
}

export interface GuardedBatch {
  readonly vault: VaultId;
  readonly batch: string;
  readonly answer: "apply" | "hold";
  readonly edited: number;
  readonly created: number;
}

export interface RecordedAlert {
  readonly id: number;
  readonly atMs: number;
  readonly alert: OwnerAlert | Readonly<Record<string, unknown>>;
}

/** More alerts than this, and the oldest go. Each is also a log line. */
export const ALERTS_KEPT = 10_000;

const bytesOf = (value: unknown): Uint8Array => Uint8Array.from(value as Uint8Array);

function tokenOf(row: Row): TokenRecord {
  return {
    ...decodeRecord<Pick<TokenRecord, "name" | "platform" | "pluginVersion" | "pairedAtMs">>(
      row.record,
    ),
    device: row.device as DeviceId,
    vault: row.vault as VaultId,
    hash: bytesOf(row.hash),
    issuedUnderEpoch: row.issued_under_epoch as EpochId,
    revoked: row.revoked === 1n,
  };
}

function pairingOf(row: Row): PairingRecord {
  return {
    id: Number(row.id),
    vault: row.vault as VaultId,
    deviceName: row.device_name as string | null,
    longHash: bytesOf(row.long_hash),
    shortHash: bytesOf(row.short_hash),
    expiresAtMs: Number(row.expires_at),
    wrongTries: Number(row.wrong_tries),
    used: row.used === 1n,
  };
}

function alertOf(row: Row): RecordedAlert {
  return {
    id: Number(row.id),
    atMs: Number(row.at),
    alert: decodeRecord<RecordedAlert["alert"]>(row.record),
  };
}

export class RuntimeRecords {
  readonly #database: JournalDatabase;

  constructor(database: JournalDatabase) {
    this.#database = database;
  }

  #run(sql: string, ...params: readonly (string | number | null | Uint8Array)[]): void {
    this.#database.transaction((write) => write.run(sql, ...params));
  }

  // Device tokens.

  tokens(): readonly TokenRecord[] {
    return this.#database.read.all("SELECT * FROM tokens ORDER BY rowid").map(tokenOf);
  }

  addToken(token: TokenRecord): void {
    const { name, platform, pluginVersion, pairedAtMs } = token;
    this.#run(
      `INSERT INTO tokens (device, vault, hash, issued_under_epoch, revoked, record)
       VALUES (?, ?, ?, ?, ?, ?)`,
      token.device,
      token.vault,
      token.hash,
      token.issuedUnderEpoch,
      token.revoked ? 1 : 0,
      encodeRecord({ name, platform, pluginVersion, pairedAtMs }),
    );
  }

  revokeToken(device: DeviceId): void {
    this.#run("UPDATE tokens SET revoked = 1 WHERE device = ?", device);
  }

  lineages(): readonly { readonly device: DeviceId; readonly lineage: LineageId }[] {
    return this.#database.read
      .all("SELECT device, lineage FROM token_lineages ORDER BY rowid")
      .map((row) => ({ device: row.device as DeviceId, lineage: row.lineage as LineageId }));
  }

  bindLineage(device: DeviceId, lineage: LineageId): void {
    this.#run(
      "INSERT OR IGNORE INTO token_lineages (device, lineage) VALUES (?, ?)",
      device,
      lineage,
    );
  }

  // Pairing codes.

  pairings(): readonly PairingRecord[] {
    return this.#database.read.all("SELECT * FROM pairing_codes ORDER BY id").map(pairingOf);
  }

  /** Returns the code's ID. */
  addPairing(pairing: Omit<PairingRecord, "id" | "wrongTries" | "used">): number {
    return this.#database.transaction((write) => {
      write.run(
        `INSERT INTO pairing_codes (vault, device_name, long_hash, short_hash, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
        pairing.vault,
        pairing.deviceName,
        pairing.longHash,
        pairing.shortHash,
        pairing.expiresAtMs,
      );
      return Number(write.get("SELECT last_insert_rowid() AS id")?.id);
    });
  }

  usePairing(id: number): void {
    this.#run("UPDATE pairing_codes SET used = 1 WHERE id = ?", id);
  }

  countWrongTry(): void {
    this.#run("UPDATE pairing_codes SET wrong_tries = wrong_tries + 1");
  }

  dropPairingsBefore(nowMs: number): void {
    this.#run("DELETE FROM pairing_codes WHERE expires_at <= ?", nowMs);
  }

  // The delete guard.

  guardedDelete(name: string): GuardedDelete | null {
    const row = this.#database.read.get("SELECT * FROM guard_deletes WHERE name = ?", name);
    if (row === undefined) return null;
    return {
      name,
      vault: row.vault as VaultId,
      device: row.device as string,
      atMs: Number(row.at),
      hold: row.hold as HoldId | null,
    };
  }

  addGuardedDelete(entry: GuardedDelete): void {
    this.#run(
      "INSERT INTO guard_deletes (name, vault, device, at, hold) VALUES (?, ?, ?, ?, ?)",
      entry.name,
      entry.vault,
      entry.device,
      entry.atMs,
      entry.hold,
    );
  }

  deletesSince(vault: VaultId, sinceMs: number): number {
    const row = this.#database.read.get(
      "SELECT count(*) AS n FROM guard_deletes WHERE vault = ? AND at > ?",
      vault,
      sinceMs,
    );
    return Number(row?.n ?? 0n);
  }

  guardedBatch(vault: VaultId, batch: string): GuardedBatch | null {
    const row = this.#database.read.get(
      "SELECT * FROM guard_batches WHERE vault = ? AND batch = ?",
      vault,
      batch,
    );
    if (row === undefined) return null;
    return {
      vault,
      batch,
      answer: row.answer as GuardedBatch["answer"],
      edited: Number(row.edited),
      created: Number(row.created),
    };
  }

  addGuardedBatch(entry: GuardedBatch): void {
    this.#run(
      "INSERT INTO guard_batches (vault, batch, answer, edited, created) VALUES (?, ?, ?, ?, ?)",
      entry.vault,
      entry.batch,
      entry.answer,
      entry.edited,
      entry.created,
    );
  }

  // Alerts.

  addAlert(alert: RecordedAlert["alert"], atMs: number): void {
    this.#database.transaction((write) => {
      write.run("INSERT INTO alerts (at, record) VALUES (?, ?)", atMs, encodeRecord(alert));
      write.run("DELETE FROM alerts WHERE id <= (SELECT max(id) FROM alerts) - ?", ALERTS_KEPT);
    });
  }

  /** The newest alerts below a number, newest first. */
  alertsBefore(before: number, limit: number): readonly RecordedAlert[] {
    return this.#database.read
      .all("SELECT * FROM alerts WHERE id < ? ORDER BY id DESC LIMIT ?", before, limit)
      .map(alertOf);
  }

  /** The newest alerts, oldest first. */
  alerts(limit: number = ALERTS_KEPT): readonly RecordedAlert[] {
    return this.#database.read
      .all("SELECT * FROM alerts ORDER BY id DESC LIMIT ?", limit)
      .map(alertOf)
      .reverse();
  }
}
