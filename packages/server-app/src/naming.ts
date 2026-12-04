/**
 * The name a device gets when it pairs. Two devices in use never have the same name, so the owner can
 * tell them apart: the second "Windows computer" is "Windows computer 2". A device that is connected
 * again takes the name of its older entry, and that entry is marked, so the owner can remove it.
 */
import type { DeviceId, VaultId } from "@obsidockd/protocol";
import type { AdminRecords } from "@obsidockd/server-store";
import type { DeviceTokens } from "./tokens.js";

const MOST_NAME = 100;

type NamingRecords = Pick<
  AdminRecords,
  "deviceNames" | "nameDevice" | "markReplaced" | "replacedDevices"
>;

const same = (a: string, b: string): boolean =>
  a.trim().toLocaleLowerCase("en") === b.trim().toLocaleLowerCase("en");

export class DeviceNaming {
  readonly #tokens: DeviceTokens;
  readonly #records: () => NamingRecords | null;

  constructor(tokens: DeviceTokens, records: () => NamingRecords | null) {
    this.#tokens = tokens;
    this.#records = records;
  }

  /** The name each device of the vault in use has on the page: the owner's, or its own. */
  #shown(vault: VaultId): ReadonlyMap<DeviceId, string> {
    const given = this.#records()?.deviceNames() ?? new Map<string, string>();
    return new Map(
      this.#tokens
        .list()
        .filter((row) => !row.removed && row.vault === vault)
        .map((row) => [row.device, given.get(row.device) ?? row.name]),
    );
  }

  /**
   * The device that a new one of the vault replaces, when it names one of that vault. Any other is
   * no device of its own: then it is a new one, and nothing is marked.
   */
  replaced(vault: VaultId, asked: unknown): DeviceId | null {
    if (typeof asked !== "string") return null;
    const known = this.#tokens.list().find((row) => row.device === asked);
    return known === undefined || known.vault !== vault ? null : known.device;
  }

  /**
   * The asked name, or the name with the first number that no other device of the vault in use has.
   * The page shows the vault beside each name, so two vaults may each have a "Windows computer".
   */
  nameFor(vault: VaultId, asked: string, replaces: DeviceId | null): string {
    const shown = this.#shown(vault);
    if (replaces !== null && asked.trim() === "") return shown.get(replaces) ?? asked;
    const others = [...shown].filter(([device]) => device !== replaces).map(([, name]) => name);
    const base = asked.trim();
    if (!others.some((name) => same(name, base))) return base;
    for (let n = 2; ; n++) {
      const end = ` ${n}`;
      const name = `${base.slice(0, MOST_NAME - end.length)}${end}`;
      if (!others.some((other) => same(other, name))) return name;
    }
  }

  /** After the newer device has its token. A name the owner gave the older one is the newer's too. */
  connectedAgain(older: DeviceId, newer: DeviceId): void {
    const records = this.#records();
    if (records === null) return;
    const given = records.deviceNames().get(older);
    if (given !== undefined) records.nameDevice(newer, given);
    records.markReplaced(older, newer);
  }

  /** The older entries of devices that were connected again, with the device that took each place. */
  replacements(): ReadonlyMap<string, string> {
    return this.#records()?.replacedDevices() ?? new Map();
  }
}
