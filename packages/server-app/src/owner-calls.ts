/**
 * What an owner may ask of the server, the same for the command line and for the admin page. An owner
 * action goes through the write lane: anything that wrote beside the running server would break
 * FR-124.
 */
import {
  type DeviceId,
  decodeSeq,
  isRevisionId,
  type RevisionId,
  type Seq,
} from "@obsidockd/protocol";
import type { OwnerAction, OwnerActionKind } from "@obsidockd/server-core";
import { type AppConfig, isHttpUrl, isVaultName } from "./config.js";
import type { ServerDriver } from "./driver.js";
import type { Logger } from "./log.js";
import type { PairingCodes } from "./pairing.js";
import type { DeviceTokens } from "./tokens.js";

export const OWNER_ACTIONS = [
  "accept-hold",
  "restore-hold",
  "decide-later",
  "confirm-restore",
  "adopt-volume",
  "confirm-device-list",
  "restore-file",
  "restore-vault",
  "undo-vault-restore",
  "delete-undo-point",
  "use-disk-version",
  "use-disk-version-all",
] as const satisfies readonly OwnerActionKind[];

export interface OwnerCallsOptions {
  readonly config: AppConfig;
  readonly driver: () => ServerDriver;
  readonly tokens: DeviceTokens;
  readonly codes: PairingCodes;
  readonly endDevice: (device: string) => void;
  /** No device may join or sync before there is an admin. */
  readonly waitsForAdmin: () => boolean;
  readonly log: Logger;
}

export type Outcome = { readonly status: number; readonly body: unknown };

export const bad = (error: string): Outcome => ({ status: 400, body: { error } });

export function optionalText(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || (typeof value === "string" && value.length < 500);
}

/** What a device, or the command line, is told until there is an admin. */
export const SETUP_FIRST = "setup-first";

/** The deep link a device opens. It holds the long code, so it is printed and never logged. */
export function deepLink(server: string, code: string): string {
  return `obsidian://itsyncs?${new URLSearchParams({ server, code })}`;
}

export class OwnerCalls {
  readonly #options: OwnerCallsOptions;

  constructor(options: OwnerCallsOptions) {
    this.#options = options;
  }

  pair(body: Record<string, unknown>): Outcome {
    const { vault, device, server, again } = body;
    if (!isVaultName(vault) || !this.#options.config.vaults.includes(vault)) {
      return bad("unknown-vault");
    }
    if (this.#options.waitsForAdmin()) return { status: 409, body: { error: SETUP_FIRST } };
    if (!optionalText(device) || !optionalText(server)) return bad("malformed");
    const name = device ?? null;
    if (name !== null && (name.trim() === "" || name.length > 100 || /\p{C}/u.test(name))) {
      return bad("bad-device-name");
    }
    if (typeof server === "string" && !isHttpUrl(server)) return bad("bad-server-address");
    let replaces: DeviceId | null = null;
    if (again !== undefined && again !== null) {
      const known = this.#options.tokens.list().find((row) => row.device === again);
      if (known === undefined || known.vault !== vault) return bad("unknown-device");
      replaces = known.device;
    }
    const pairing = this.#options.codes.create(vault, name, replaces);
    if (pairing === null) return { status: 429, body: { error: "too-many-open-codes" } };
    this.#options.log.info("pairing-code-created", { vault });
    const address = server ?? this.#options.config.publicUrl;
    return {
      status: 200,
      body: {
        id: pairing.id,
        code: pairing.longCode,
        shortCode: pairing.shortCode,
        expiresAt: new Date(pairing.expiresAtMs).toISOString(),
        link: address === null ? null : deepLink(address, pairing.longCode),
      },
    };
  }

  removeDevice(body: Record<string, unknown>): Outcome {
    const { device } = body;
    if (typeof device !== "string") return bad("malformed");
    const known = this.#options.tokens.list().find((row) => row.device === device);
    if (known === undefined || !this.#options.tokens.revoke(device)) {
      return { status: 404, body: { error: "unknown-device" } };
    }
    this.#options.endDevice(device);
    this.#options.log.info("device-removed", { device, vault: known.vault });
    return { status: 200, body: { removed: device } };
  }

  async ownerAction(body: Record<string, unknown>): Promise<Outcome> {
    const action = ownerActionOf(body);
    if (action === null) return bad("malformed");
    const result = await this.#options.driver().ownerAction(action);
    this.#options.log.info("owner-action", {
      route: action.action,
      result: result === null ? "not-started" : result.kind,
    });
    if (result === null) return { status: 503, body: { error: "not-started" } };
    return { status: 200, body: plain(result) };
  }
}

/** Sequences are written as decimal text, as on the wire. */
function plainValue(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, plainValue));
}

export function ownerActionOf(body: Record<string, unknown>): OwnerAction | null {
  const { action, vault, target, base, head } = body;
  const kind = OWNER_ACTIONS.find((known) => known === action);
  if (kind === undefined || !optionalText(vault) || !optionalText(target)) return null;
  if (vault !== undefined && vault !== null && !isVaultName(vault)) return null;
  let revision: RevisionId | null = null;
  if (base !== undefined && base !== null) {
    if (!isRevisionId(base)) return null;
    revision = base;
  }
  let seen: Seq | null = null;
  if (head !== undefined && head !== null) {
    const decoded = decodeSeq(head);
    if (!decoded.ok) return null;
    seen = decoded.value;
  }
  return { action: kind, vault: vault ?? null, target: target ?? null, base: revision, head: seen };
}
