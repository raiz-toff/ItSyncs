import type { DeviceId, EpochId, LineageId, VaultId } from "@obsidockd/protocol";
import type { AuthPort } from "../ports/index.js";

const SEPARATOR = "\u0000";

/** What outlives a crash of the double that writes to it. */
export interface AuthDisk {
  readonly issued: Map<string, { readonly device: DeviceId; readonly vault: VaultId }>;
  /** The epoch each device's token was issued under, when the script names one. */
  readonly issuedUnder: Map<DeviceId, EpochId>;
  readonly lineages: Map<DeviceId, readonly LineageId[]>;
  readonly revoked: Set<string>;
}

/**
 * The `AuthPort` double (table-h-interfaces section 9). It accepts every token `tokenFor` issued, for
 * the one vault that token names, and nothing else. Scripted suspension is a token issued under an
 * earlier epoch: the machine's check 3 then fails for it while the device list waits for the owner.
 */
export class AcceptAllAuth implements AuthPort {
  readonly #disk: AuthDisk;
  readonly #defaultEpoch: EpochId;
  readonly #contacts: DeviceId[] = [];

  constructor(
    defaultEpoch: EpochId,
    disk: AuthDisk = {
      issued: new Map(),
      issuedUnder: new Map(),
      lineages: new Map(),
      revoked: new Set(),
    },
  ) {
    this.#defaultEpoch = defaultEpoch;
    this.#disk = disk;
  }

  /** Issues the token a device of this vault presents. Asking again returns the same token. */
  tokenFor(device: DeviceId, vault: VaultId): string {
    const token = ["token", vault, device].join(SEPARATOR);
    this.#disk.issued.set(token, { device, vault });
    return token;
  }

  authenticate(
    token: string,
    vault: VaultId,
  ): { kind: "valid"; device: DeviceId; issuedUnderEpoch: EpochId } | { kind: "invalid" } {
    const issued = this.#disk.issued.get(token);
    if (issued === undefined || issued.vault !== vault || this.#disk.revoked.has(token)) {
      return { kind: "invalid" };
    }
    this.#contacts.push(issued.device);
    return {
      kind: "valid",
      device: issued.device,
      issuedUnderEpoch: this.#disk.issuedUnder.get(issued.device) ?? this.#defaultEpoch,
    };
  }

  bindLineage(device: DeviceId, lineage: LineageId): void {
    const bound = this.#disk.lineages.get(device) ?? [];
    if (!bound.includes(lineage)) this.#disk.lineages.set(device, [...bound, lineage]);
  }

  // The script.

  /** This device's token now counts as issued under the given epoch, which suspends it (FR-083). */
  issueUnder(device: DeviceId, epoch: EpochId): void {
    this.#disk.issuedUnder.set(device, epoch);
  }

  /** The owner revoked this token, with immediate effect. */
  revoke(token: string): void {
    this.#disk.revoked.add(token);
  }

  /** The owner authorised a revoked token again, as when the device is paired again. */
  reinstate(token: string): void {
    this.#disk.revoked.delete(token);
  }

  /** The lineages bound to this device, oldest first. */
  boundLineages(device: DeviceId): readonly LineageId[] {
    return [...(this.#disk.lineages.get(device) ?? [])];
  }

  /** Each device a valid token identified, in order. An invalid token adds nothing. */
  contacts(): readonly DeviceId[] {
    return [...this.#contacts];
  }

  /** Ends this instance and opens the same durable state again. */
  crash(): AcceptAllAuth {
    return new AcceptAllAuth(this.#defaultEpoch, this.#disk);
  }
}
