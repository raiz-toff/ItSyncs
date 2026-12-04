/**
 * Device tokens (constitution, Principle VIII): one device, one vault, stored only as a SHA-256
 * hash, compared in constant time, and refused from the moment they are revoked. The token is 256
 * random bits, so a fast hash is enough.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { DeviceId, EpochId, LineageId, VaultId } from "@obsidockd/protocol";
import type { AuthPort } from "@obsidockd/server-core";
import type { RuntimeRecords } from "@obsidockd/server-store";
import { TOKEN_PREFIXES } from "./old-names.js";
import { sha256Bytes } from "./runtime-ports.js";

export const TOKEN_PREFIX = "itsyncs_";
const TOKEN_BODY = /^[A-Za-z0-9_-]{43}$/;

/** A token made before the product's rename has the old prefix, and it keeps working. */
function hasTokenShape(token: string): boolean {
  return [TOKEN_PREFIX, ...TOKEN_PREFIXES].some(
    (prefix) => token.startsWith(prefix) && TOKEN_BODY.test(token.slice(prefix.length)),
  );
}

export interface DeviceFacts {
  readonly device: DeviceId;
  readonly vault: VaultId;
  readonly name: string;
  readonly platform: string;
  readonly pluginVersion: string;
  readonly pairedAtMs: number;
}

/** Where the rows are kept. Each call returns once its change is durable. */
export type TokenRecords = Pick<
  RuntimeRecords,
  "tokens" | "addToken" | "revokeToken" | "lineages" | "bindLineage"
>;

interface TokenRow {
  readonly facts: DeviceFacts;
  readonly hash: Buffer;
  readonly issuedUnderEpoch: EpochId;
  revoked: boolean;
}

export interface ListedDevice extends DeviceFacts {
  readonly removed: boolean;
}

export class DeviceTokens implements AuthPort {
  readonly #rows = new Map<DeviceId, TokenRow>();
  readonly #lineages = new Map<DeviceId, readonly LineageId[]>();
  readonly #records: TokenRecords | null;

  /** With no records, everything is kept in memory alone. */
  constructor(records: TokenRecords | null = null) {
    this.#records = records;
    for (const row of records?.tokens() ?? []) {
      const { device, vault, name, platform, pluginVersion, pairedAtMs } = row;
      this.#rows.set(device, {
        facts: { device, vault, name, platform, pluginVersion, pairedAtMs },
        hash: Buffer.from(row.hash),
        issuedUnderEpoch: row.issuedUnderEpoch,
        revoked: row.revoked,
      });
    }
    for (const { device, lineage } of records?.lineages() ?? []) this.#keep(device, lineage);
  }

  /** Issues the one token of a new device. The token itself is returned here and kept nowhere. */
  issue(facts: DeviceFacts, epoch: EpochId): string {
    if (this.#rows.has(facts.device)) throw new Error("a device has one token");
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const row: TokenRow = {
      facts,
      hash: sha256Bytes(token),
      issuedUnderEpoch: epoch,
      revoked: false,
    };
    this.#records?.addToken({
      ...facts,
      hash: row.hash,
      issuedUnderEpoch: epoch,
      revoked: false,
    });
    this.#rows.set(facts.device, row);
    return token;
  }

  /** The device and vault a token is for, or null for anything but a token in force. */
  identify(token: string | null): { device: DeviceId; vault: VaultId } | null {
    const row = this.#find(token);
    return row === null ? null : { device: row.facts.device, vault: row.facts.vault };
  }

  authenticate(
    token: string,
    vault: VaultId,
  ): { kind: "valid"; device: DeviceId; issuedUnderEpoch: EpochId } | { kind: "invalid" } {
    const row = this.#find(token);
    if (row === null || row.facts.vault !== vault) return { kind: "invalid" };
    return { kind: "valid", device: row.facts.device, issuedUnderEpoch: row.issuedUnderEpoch };
  }

  bindLineage(device: DeviceId, lineage: LineageId): void {
    if (this.boundLineages(device).includes(lineage)) return;
    this.#records?.bindLineage(device, lineage);
    this.#keep(device, lineage);
  }

  #keep(device: DeviceId, lineage: LineageId): void {
    this.#lineages.set(device, [...(this.#lineages.get(device) ?? []), lineage]);
  }

  boundLineages(device: DeviceId): readonly LineageId[] {
    return [...(this.#lineages.get(device) ?? [])];
  }

  /** Disables the device's token at once. Returns false when there is no such device in force. */
  revoke(device: DeviceId): boolean {
    const row = this.#rows.get(device);
    if (row === undefined || row.revoked) return false;
    this.#records?.revokeToken(device);
    row.revoked = true;
    return true;
  }

  /** The epoch a device's token was issued under, or null for no such device. */
  issuedUnder(device: DeviceId): EpochId | null {
    return this.#rows.get(device)?.issuedUnderEpoch ?? null;
  }

  list(): readonly ListedDevice[] {
    return [...this.#rows.values()].map(({ facts, revoked }) => ({ ...facts, removed: revoked }));
  }

  /**
   * Every row is compared whole and the search never stops early, so the time taken says nothing
   * about which row, if any, matched.
   */
  #find(token: string | null): TokenRow | null {
    if (token === null || !hasTokenShape(token)) return null;
    const hash = sha256Bytes(token);
    let found: TokenRow | null = null;
    for (const row of this.#rows.values()) {
      if (timingSafeEqual(row.hash, hash) && !row.revoked) found = row;
    }
    return found;
  }
}
