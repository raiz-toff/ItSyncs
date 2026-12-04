/**
 * What this device can store (A6 point 5, A7; specs/004-path-rules, rules 6 to 9). The names and the
 * lengths each platform takes are one table, in `@obsidockd/sync-rules`. The device refuses
 * (quarantines) a path rather than trying it. A refused path stays on the server and on every other
 * device, and `whyNotHere` says in one sentence why this device does not hold it.
 */
import type {
  DeviceCapabilities,
  PathPolicy,
  SelectiveSyncRules,
  VaultPath,
} from "@obsidockd/protocol";
import {
  nameForEveryPlatform,
  type Platform,
  type PlatformProblem,
  platformProblem,
} from "@obsidockd/sync-rules";
import { isHidden } from "./vault/path-index.js";

export type HostPlatform = Platform;

export interface PlatformPlace {
  readonly platform: HostPlatform;
  /**
   * The vault's own folder as the platform names it, like `C:\Users\Ana\Notes`. The longest path
   * counts from the top of the disk, so it follows the real folder. Absent or null: a usual length.
   */
  readonly root?: string | null;
  /** Windows only: long paths are turned on for this computer. */
  readonly longPaths?: boolean;
}

/** Why this device does not hold a path. */
export type NotHere =
  /** The host's own rule: Obsidian neither lists nor reports a hidden file. */
  | { readonly reason: "hidden"; readonly name: string; readonly because: string }
  /** The host's own rule: the core sees NFC paths only. */
  | { readonly reason: "accents-apart"; readonly name: string; readonly because: string }
  | PlatformProblem;

/**
 * Why this device cannot hold the path, or null when it can. The sentence is for the person: which
 * name, where, and why.
 */
export function whyNotHere(path: string, place: PlatformPlace): NotHere | null {
  const found = platformProblem(path, place.platform, {
    ...(typeof place.root === "string" && place.root !== "" ? { root: place.root } : {}),
    ...(place.longPaths === true ? { longPaths: true } : {}),
  });
  if (found !== null) return found;
  // The Vault API neither lists nor reports a hidden file, so this device cannot hold one.
  if (isHidden(path)) {
    const name = path.split("/").find((each) => each.startsWith(".")) ?? path;
    return {
      reason: "hidden",
      name,
      because: `"${path}" is not kept on this device, because the name "${name}" starts with a dot and Obsidian does not show such files.`,
    };
  }
  // Another form could never be found again at its own path.
  if (path.normalize("NFC") !== path) {
    return {
      reason: "accents-apart",
      name: path,
      because: `"${path}" is not kept on this device, because its accents are written apart from their letters. Typing the name again fixes that.`,
    };
  }
  return null;
}

/**
 * A path close to this one that every platform can hold, or null when the path is fine everywhere or
 * no close name helps (a path that is too long). It is only ever offered: a rename is the person's.
 */
export function pathForEveryPlatform(path: string): string | null {
  const offered = path.split("/").map(nameForEveryPlatform).join("/");
  return offered === path ? null : offered;
}

export interface PlatformCapabilitiesOptions extends PlatformPlace {
  readonly paths: PathPolicy;
  /** The largest file this device reads into memory (X3-C), as in `ObsidianAssumptions`. */
  readonly fileLimit: number | null;
}

/** `DeviceCapabilities` for one platform. */
export function platformCapabilities(options: PlatformCapabilitiesOptions): DeviceCapabilities {
  const { paths, fileLimit } = options;
  return {
    canRepresent(path: VaultPath): boolean {
      if (!paths.check(path).ok) return false;
      return whyNotHere(path, options) === null;
    },
    fitsOnDevice: (size) => fileLimit === null || size <= fileLimit,
    inSelectiveSync: (rules: SelectiveSyncRules, path) =>
      !rules.excludedFolders.some(
        (folder) => paths.sameKey(folder, path) || paths.isAncestor(folder, path),
      ),
  };
}
