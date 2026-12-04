/**
 * Signs that something else syncs this vault too (specs/005-plugin-safety, part 2; plan item F12,
 * risk R2). A tool that removes files from this device, or puts older ones back, looks to sync
 * exactly like the person deleting or changing them.
 *
 * What is read: the text of the vault folder's own path, a fixed list of marker names in the top
 * folder, and two files of Obsidian's settings folder. Nothing outside the vault is read, and nothing
 * of another tool is changed.
 */
import type { AdapterLike } from "./api.js";
import { OLD_PLUGIN_FINDING, OLD_PLUGIN_ID, RENAMED } from "./old-names.js";

export interface OtherSyncFinding {
  /** The same for the same sign, so an answer of the person can be kept for it. */
  readonly id: string;
  /** The tool, by the name its own users know. */
  readonly name: string;
  /** What was seen, in one sentence. */
  readonly seen: string;
  /** What can go wrong, in one sentence. */
  readonly risk: string;
}

export interface OtherSyncProbe {
  /** The vault's own folder as the platform names it, or null where Obsidian does not tell it. */
  readonly vaultFolder: string | null;
  /** The folder of Obsidian's settings in this vault, or null when it is not known: none is guessed. */
  readonly settingsFolder: string | null;
  readonly adapter: Pick<AdapterLike, "exists" | "read">;
}

const RISK = {
  cloud:
    "A cloud folder can remove files from this device to save space, or put older files back. Sync cannot tell that from you deleting or changing them, and would send it to the server and to your other devices.",
  folder:
    "Two tools that write the same files can each undo what the other did, bring back notes you deleted, and make conflict copies of notes that nobody edited twice.",
  plugin:
    "Two sync plugins on one vault each take the other's writes for your edits. Notes can be doubled, or come back after you deleted them.",
  git: "A git pull or checkout changes many files at once. Sync takes that for your own edits and deletes, and sends them to the server and to your other devices.",
} as const;

interface CloudFolder {
  readonly id: string;
  readonly name: string;
  /** Tested on each folder name of the path, in lower case. */
  readonly folder: RegExp;
  /** Tested on the folder name after macOS's `CloudStorage`, where each program has its mount. */
  readonly mount?: RegExp;
}

/** Folders that a cloud program keeps in step, by the names those programs give them. */
const CLOUD_FOLDERS: readonly CloudFolder[] = [
  // macOS and iOS keep iCloud Drive under "Mobile Documents", Windows under "iCloudDrive".
  {
    id: "icloud",
    name: "iCloud Drive",
    folder: /^(mobile documents|iclouddrive|icloud drive|com~apple~clouddocs|icloud~.+)$/,
  },
  { id: "onedrive", name: "OneDrive", folder: /^onedrive($| - .+)/, mount: /^onedrive/ },
  { id: "dropbox", name: "Dropbox", folder: /^dropbox($| \(.+\)$)/, mount: /^dropbox/ },
  {
    id: "google-drive",
    name: "Google Drive",
    folder: /^(google drive|google drive \(.+\)|googledrive|my drive|google drive file stream)$/,
    mount: /^googledrive/,
  },
  { id: "pcloud", name: "pCloud", folder: /^(pclouddrive|pcloud drive|pcloud sync|pcloud)$/ },
  { id: "mega", name: "MEGA", folder: /^(mega|megasync|megasync downloads)$/ },
  { id: "nextcloud", name: "Nextcloud", folder: /^(nextcloud|owncloud)$/ },
  { id: "box", name: "Box", folder: /^(box sync|box drive)$/, mount: /^box-/ },
  { id: "proton-drive", name: "Proton Drive", folder: /^proton ?drive$/, mount: /^protondrive/ },
  { id: "synology-drive", name: "Synology Drive", folder: /^(synologydrive|cloudstation)$/ },
  { id: "yandex-disk", name: "Yandex Disk", folder: /^yandex\.?disk$/ },
];

/** The cloud folder a path is inside, or null. Only the text of the path is looked at. */
export function cloudFolderOf(
  path: string,
): { readonly id: string; readonly name: string; readonly folder: string } | null {
  const names = path.split(/[\\/]+/).filter((name) => name !== "");
  for (const [at, name] of names.entries()) {
    const lower = name.toLowerCase();
    const mounted = names[at - 1]?.toLowerCase() === "cloudstorage";
    for (const cloud of CLOUD_FOLDERS) {
      if (cloud.folder.test(lower) || (mounted && cloud.mount?.test(lower) === true)) {
        return { id: cloud.id, name: cloud.name, folder: name };
      }
    }
  }
  return null;
}

interface Marker {
  readonly id: string;
  readonly name: string;
  /** Names in the vault's top folder that only this tool makes. */
  readonly names: readonly string[];
  readonly risk: string;
}

const MARKERS: readonly Marker[] = [
  {
    id: "syncthing",
    name: "Syncthing",
    names: [".stfolder", ".stignore", ".stversions"],
    risk: RISK.folder,
  },
  { id: "dropbox", name: "Dropbox", names: [".dropbox", ".dropbox.cache"], risk: RISK.cloud },
  {
    id: "nextcloud",
    name: "Nextcloud",
    names: [".nextcloudsync.log", ".owncloudsync.log", ".sync-exclude.lst"],
    risk: RISK.cloud,
  },
  { id: "resilio", name: "Resilio Sync", names: [".sync"], risk: RISK.folder },
  {
    id: "google-drive",
    name: "Google Drive",
    names: [".tmp.drivedownload", ".tmp.driveupload"],
    risk: RISK.cloud,
  },
  {
    id: "synology-drive",
    name: "Synology Drive",
    names: [".SynologyWorkingDirectory"],
    risk: RISK.cloud,
  },
  { id: "freefilesync", name: "FreeFileSync", names: ["sync.ffs_db"], risk: RISK.folder },
];

/**
 * Community plugins that sync a whole vault, by their ID in Obsidian's directory (read 2026-12-03
 * from `community-plugins.json` of `obsidianmd/obsidian-releases`).
 */
export const SYNC_PLUGINS: Readonly<Record<string, string>> = {
  "obsidian-livesync": "Self-hosted LiveSync",
  "remotely-save": "Remotely Save",
  "remotely-secure": "Remotely Sync",
  "fast-note-sync": "Fast Note Sync",
  "system3-relay": "Relay",
  yaos: "YAOS",
  "syncthing-integration": "Syncthing Integration",
  "syncthing-manager": "Syncthing Manager",
  "google-drive-sync": "Google Drive Sync",
  tether: "Tether",
  "vault-sync": "VaultSync",
  "sync-vault-ce": "Sync Vault",
  "cloud-sync": "Cloud sync",
  "simple-webdav": "Simple WebDAV Sync",
  "livi-webdav-sync": "WebDAV sync",
  "alipan-sync": "Alipan Sync",
  "yadisk-sync": "Yandex Disk Sync",
  multisync: "Multi Cloud Sync",
  "air-sync": "Air Sync",
  synch: "Synchrun",
  ons: "BetaX NAS Sync",
  rsync: "Rsync",
  "vault-bridge-sftp": "Vault Bridge SFTP",
  "simple-storage-sync-and-backup": "S3 Sync + Backup",
  "remote-vault-sync": "Remote Vault Sync",
  "vaultguard-sync": "VaultGuard Sync",
  "engram-vault-sync": "Engram Vault Sync",
  peerdraft: "Peerdraft",
  // These sync with a git host through its web API, so they need no `.git` folder.
  fit: "Fit",
  "github-gitless-sync": "GitHub Gitless Sync",
  "direct-git-sync": "Direct Git Sync",
  octosync: "Octosync",
  "vault-sync-rest": "Vault Sync (REST)",
  "github-octokit": "GitHub Octokit Sync",
};

/** Plugins that run git in the vault's own `.git` folder. Without that folder they sync nothing. */
export const GIT_PLUGINS: Readonly<Record<string, string>> = {
  "obsidian-git": "Git (the Obsidian Git plugin)",
  "github-sync": "GitHub Sync",
  "git-integration": "Git Integration",
  "cicada-sync": "Cicada Synchronizer",
};

/** The IDs a settings file lists as turned on: an array of IDs, or an object of ID to true. */
export function enabledIn(text: string | null): string[] {
  if (text === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (Array.isArray(parsed)) {
    return parsed.filter((each): each is string => typeof each === "string");
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  return Object.entries(parsed)
    .filter(([, on]) => on === true)
    .map(([id]) => id);
}

async function has(probe: OtherSyncProbe, path: string): Promise<boolean> {
  try {
    return await probe.adapter.exists(path);
  } catch {
    return false;
  }
}

async function textOf(probe: OtherSyncProbe, path: string): Promise<string | null> {
  try {
    return (await has(probe, path)) ? await probe.adapter.read(path) : null;
  } catch {
    return null;
  }
}

/**
 * Every sign found now, in a fixed order: the folder, the markers, Obsidian's own Sync, plugins, git.
 * A sign that cannot be read is no sign: nothing is guessed.
 */
export async function findOtherSync(probe: OtherSyncProbe): Promise<OtherSyncFinding[]> {
  const out: OtherSyncFinding[] = [];
  const cloud = probe.vaultFolder === null ? null : cloudFolderOf(probe.vaultFolder);
  if (cloud !== null) {
    out.push({
      id: `folder:${cloud.id}`,
      name: cloud.name,
      seen: `This vault is inside the folder "${cloud.folder}", which ${cloud.name} keeps in step.`,
      risk: RISK.cloud,
    });
  }
  for (const marker of MARKERS) {
    let found: string | null = null;
    for (const name of marker.names) {
      if (await has(probe, name)) {
        found = name;
        break;
      }
    }
    if (found === null || out.some((each) => each.id === `folder:${marker.id}`)) continue;
    out.push({
      id: `marker:${marker.id}`,
      name: marker.name,
      seen: `The top folder of this vault holds "${found}", which ${marker.name} makes in a folder it syncs.`,
      risk: marker.risk,
    });
  }
  const settings = probe.settingsFolder;
  if (settings === null) return out;
  const core = enabledIn(await textOf(probe, `${settings}/core-plugins.json`));
  if (core.includes("sync")) {
    out.push({
      id: "core:sync",
      name: "Obsidian Sync",
      seen: "Obsidian's own Sync is turned on for this vault (Settings, Core plugins).",
      risk: RISK.plugin,
    });
  }
  const plugins = enabledIn(await textOf(probe, `${settings}/community-plugins.json`));
  for (const id of plugins) {
    const name = SYNC_PLUGINS[id];
    if (name === undefined) continue;
    out.push({
      id: `plugin:${id}`,
      name,
      seen: `The plugin "${name}" is turned on in this vault.`,
      risk: RISK.plugin,
    });
  }
  // The plugin under its name from before the product's rename, which shares this one's records.
  if (RENAMED && plugins.includes(OLD_PLUGIN_ID)) out.push({ ...OLD_PLUGIN_FINDING });
  const git = plugins.filter((id) => GIT_PLUGINS[id] !== undefined);
  if (git.length > 0 && (await has(probe, ".git"))) {
    for (const id of git) {
      const name = GIT_PLUGINS[id] as string;
      out.push({
        id: `git:${id}`,
        name,
        seen: `This vault is a git repository, and the plugin "${name}" is turned on.`,
        risk: RISK.git,
      });
    }
  }
  return out;
}

/** The findings the person has not answered yet. */
export function unanswered(
  found: readonly OtherSyncFinding[],
  accepted: readonly string[],
): OtherSyncFinding[] {
  return found.filter((each) => !accepted.includes(each.id));
}
