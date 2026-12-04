import type {
  DeviceCapabilities,
  DeviceCapabilitiesSource,
  SelectiveSyncRules,
  VaultPath,
} from "@obsidockd/protocol";
import { cloneData } from "@obsidockd/protocol/testing";

export interface ScriptedDeviceCapabilitiesOptions {
  /** Paths this device cannot represent. */
  readonly unrepresentable?: Iterable<VaultPath>;
  /** The largest file that fits. No limit when absent. */
  readonly maxFileSize?: number;
  readonly rules?: SelectiveSyncRules;
}

/**
 * The `DeviceCapabilities` and `DeviceCapabilitiesSource` double. The three capability answers are
 * pure. Only `selectiveSyncRules` depends on the rules currently held.
 */
export class ScriptedDeviceCapabilities implements DeviceCapabilities, DeviceCapabilitiesSource {
  readonly #unrepresentable: ReadonlySet<VaultPath>;
  readonly #maxFileSize: number;
  #rules: SelectiveSyncRules;

  constructor(options: ScriptedDeviceCapabilitiesOptions = {}) {
    this.#unrepresentable = new Set(options.unrepresentable ?? []);
    this.#maxFileSize = options.maxFileSize ?? Number.POSITIVE_INFINITY;
    this.#rules = cloneData(options.rules ?? { excludedFolders: [] });
  }

  canRepresent(path: VaultPath): boolean {
    return !this.#unrepresentable.has(path);
  }

  fitsOnDevice(size: number): boolean {
    return size <= this.#maxFileSize;
  }

  inSelectiveSync(rules: SelectiveSyncRules, path: VaultPath): boolean {
    return !rules.excludedFolders.some(
      (folder) => path === folder || path.startsWith(`${folder}/`),
    );
  }

  selectiveSyncRules(): SelectiveSyncRules {
    return cloneData(this.#rules);
  }

  /** The user changes the selective-sync rules. */
  setRules(rules: SelectiveSyncRules): void {
    this.#rules = cloneData(rules);
  }
}
