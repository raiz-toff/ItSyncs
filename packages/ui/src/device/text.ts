/**
 * The words of the device's screens, in one place (DESIGN.md 13: ready for translation). Each entry
 * is whole sentences. Nothing is joined from pieces.
 *
 * Every state says what happened, what is kept, and what to do. A sentence says only what the
 * device knows: what it did, what the server answered, and what it holds now.
 */
import { bytes, count, plural } from "../format.js";
import type { StateText } from "../parts.js";
import type { DiskFullFacts, FullCheckReason, PauseReason } from "./facts.js";

export interface LabelledText extends StateText {
  readonly label: string;
  /** The one short reason under the label: what is kept, or who acts. It names no file. */
  readonly line: string;
}

const NOTHING = "Nothing to do.";
const KEPT_HERE = "Your files and unsent changes are kept on this device.";

export const STATUS = {
  notConnected: (): LabelledText => ({
    label: "Not connected",
    line: "Your files stay on this device only.",
    what: "This vault is not connected to a server yet.",
    safe: "Your files are on this device only. Nothing is sent.",
    todo: "Connect to a server to start syncing.",
  }),
  starting: (): LabelledText => ({
    label: "Starting",
    line: "Your files are as you left them.",
    what: "Sync is starting and has not checked anything yet.",
    safe: "Your files are on this device as you left them.",
    todo: NOTHING,
  }),
  synced: (): LabelledText => ({
    label: "Synced",
    line: "Nothing is waiting to be sent.",
    what: "At the last check, everything this device syncs was the same here and on the server.",
    safe: "Nothing is waiting to be sent, and nothing needs attention.",
    todo: NOTHING,
  }),
  syncing: (): LabelledText => ({
    label: "Syncing",
    line: "You can keep writing.",
    what: "This device is checking with the server, or a change is being sent or received.",
    safe: "Each change stays on this device until the server has confirmed it.",
    todo: "Nothing to do. You can keep writing.",
  }),
  sending: (n: number): LabelledText => ({
    label: plural(n, "Syncing, {n} to send", "Syncing, {n} to send"),
    line: plural(n, "{n} change to send, kept here.", "{n} changes to send, kept here."),
    what: plural(
      n,
      "{n} change is waiting to be sent to the server.",
      "{n} changes are waiting to be sent to the server.",
    ),
    safe: "Each change stays on this device until the server has confirmed it.",
    todo: "Nothing to do. You can keep writing.",
  }),
  transfer: (direction: "upload" | "download", name: string, percent: number): LabelledText => ({
    label:
      direction === "upload"
        ? `Uploading ${name}, ${count(percent)}%`
        : `Downloading ${name}, ${count(percent)}%`,
    line:
      direction === "upload" ? "The file stays on this device." : "Nothing here is replaced yet.",
    what:
      direction === "upload"
        ? `"${name}" is being sent in parts.`
        : `"${name}" is being received in parts.`,
    safe:
      direction === "upload"
        ? "The file stays on this device. If the connection drops, the parts the server has are not sent again for some days."
        : "Nothing here is replaced until the whole file has arrived and been checked.",
    todo: "Nothing to do. You can keep writing.",
  }),
  fullCheck: (
    reason: FullCheckReason,
    done: number | null,
    total: number | null,
  ): LabelledText => ({
    label:
      done !== null && total !== null
        ? `Checking files, ${count(done)} of ${count(total)}`
        : "Checking all files",
    line: "The check deletes nothing.",
    what: FULL_CHECK_WHAT[reason],
    safe: "The check deletes nothing. If this device has text that the server never had, both versions are kept.",
    todo: "Nothing to do. You can close Obsidian: the check continues next time.",
  }),
  offline: (n: number): LabelledText =>
    n === 0
      ? {
          label: "Offline",
          line: "What you write is saved here.",
          what: "The server does not answer. It may be off, or this device may have no connection.",
          safe: "Your files are on this device, and what you write stays here until it is sent.",
          todo: "Nothing to do. This device tries again by itself. You can keep writing.",
        }
      : {
          label: plural(n, "Offline, {n} waiting", "Offline, {n} waiting"),
          line: plural(n, "{n} change waits on this device.", "{n} changes wait on this device."),
          what: plural(
            n,
            "The server does not answer, and {n} change is waiting to be sent.",
            "The server does not answer, and {n} changes are waiting to be sent.",
          ),
          safe: "Changes that wait are saved on this device.",
          todo: "Nothing to do. This device tries again by itself. You can keep writing.",
        },
  diskFull: ({ sources, neededBytes, trying }: DiskFullFacts): LabelledText => ({
    label: "Device full: sync paused",
    line: trying ? "Checking whether there is room now." : "Nothing is lost. Free some space.",
    what:
      sources.length > 1
        ? "This device is full. There is no room for the plugin's own data and none for files from the server, so sync is paused."
        : sources[0] === "vault"
          ? "This device is full. A file from the server has no room in the vault, so sync is paused."
          : "This device is full. The plugin's own data has no room, so sync is paused.",
    safe: "Nothing is lost. Your files and unsent changes are kept on this device, and what you write is sent later. If you delete or rename files meanwhile, you may be asked about them.",
    todo:
      neededBytes === null
        ? "Free some space: empty the trash, or remove files or apps you do not need. Do not clear Obsidian's own data, because unsent changes are kept there. Sync goes on by itself."
        : `Free at least ${bytes(neededBytes)}: empty the trash, or remove files or apps you do not need. Do not clear Obsidian's own data, because unsent changes are kept there. Sync goes on by itself.`,
  }),
  setupFirst: (): LabelledText => ({
    label: "Set up the server first",
    line: "The server is not set up yet.",
    what: "The server answers, but it accepts no changes until its owner has chosen a password.",
    safe: KEPT_HERE,
    todo: "If you are the owner, open the admin page and follow the steps there. Sync then starts by itself.",
  }),
  rateLimited: (): LabelledText => ({
    label: "Server asks to wait",
    line: "It got many requests from here. Nothing is lost.",
    what: "The server got too many requests from this address in a short time, so it refuses some.",
    safe: KEPT_HERE,
    todo: "Nothing to do. This device tries again by itself, usually within a minute.",
  }),
  waitingOwner: (): LabelledText => ({
    label: "Waiting for the owner",
    line: "The server's owner must confirm this device.",
    what: "The server was restored from a backup. Its owner must confirm this device before sync continues.",
    safe: KEPT_HERE,
    todo: "Nothing to do here. If you are the owner, open the admin page. This device tries again by itself.",
  }),
  paused: (reason: PauseReason | null): LabelledText => ({
    label: "Server paused sync",
    line: "Your files and unsent changes are kept here.",
    what: reason === null ? "The server has paused sync." : PAUSE_WHAT[reason],
    safe: KEPT_HERE,
    todo:
      reason === "sequence-exhausted"
        ? "Tell the server's owner. This device tries again by itself."
        : "Nothing to do here. This device tries again by itself. If this lasts a day, tell the server's owner.",
  }),
  waiting: (): LabelledText => ({
    label: "Waiting for the server",
    line: "Your files and unsent changes are kept here.",
    what: "The server asked this device to try again later.",
    safe: KEPT_HERE,
    todo: "Nothing to do here. This device tries again by itself. If this lasts a day, tell the server's owner.",
  }),
  needsYou: (n: number): LabelledText => ({
    label: plural(n, "{n} item needs attention", "{n} items need attention"),
    line: "Nothing is deleted while you decide.",
    what: plural(
      n,
      "{n} item on this device needs attention.",
      "{n} items on this device need attention.",
    ),
    safe: "Each item below says what is kept, and where.",
    todo: "Look at the items under Needs attention.",
  }),
  unconfirmed: (): LabelledText => ({
    label: "Can't confirm yet",
    line: "Your files and unsent changes are kept here.",
    what: "This device could not confirm that it is up to date.",
    safe: KEPT_HERE,
    todo: "Choose Sync now. If this lasts, test the connection and tell the server's owner.",
  }),
  updateNeeded: (): LabelledText => ({
    label: "Update needed",
    line: "Your files and unsent changes are kept here.",
    what: "Sync stopped: this plugin and the server use versions that do not work together.",
    safe: KEPT_HERE,
    todo: "Update the plugin. If it is up to date, ask the server's owner to update the server.",
  }),
  connectAgain: (): LabelledText => ({
    label: "Connect again",
    line: "Your files and unsent changes are kept here.",
    what: "Sync stopped: the server no longer accepts this device. It may have been removed from the server's list of devices.",
    safe: KEPT_HERE,
    todo: "Connect this device again.",
  }),
  anotherCopy: (): LabelledText => ({
    label: "Connect again",
    line: "Your files and unsent changes are kept here.",
    what: "Sync stopped: the server knows a newer copy of this device. This happens after a backup is restored, or after the app is copied to another device.",
    safe: KEPT_HERE,
    todo: "Connect this copy again.",
  }),
  stopped: (): LabelledText => ({
    label: "Sync stopped",
    line: "Your files and unsent changes are kept here.",
    what: "Sync stopped because of an unexpected problem.",
    safe: KEPT_HERE,
    todo: "Copy the details and report the problem.",
  }),
  unknown: (): LabelledText => ({
    label: "Sync needs attention",
    line: "The plugin changes no file because of it.",
    what: "Sync reports a problem that this version of the plugin does not know.",
    safe: "The plugin changes no file because of it.",
    todo: "Update the plugin. If that does not help, copy the details and report the problem.",
  }),
} as const;

const FULL_CHECK_WHAT: Readonly<Record<FullCheckReason, string>> = {
  "first-sync": "First sync. Every file on this device is compared with the server.",
  "away-long":
    "This device was away for a long time, so every file is compared with the server. Deletes and renames made here that the server had not received are not sent.",
  "server-restored":
    "The server was restored, so every file is compared with it. Deletes and renames made here that the server had not received are not sent.",
  "data-lost":
    "The sync data on this device was reset, so every file is compared with the server. Deletes and renames made here that the server had not received are not sent.",
  unknown:
    "Every file on this device is compared with the server. Deletes and renames made here that the server had not received are not sent.",
};

const PAUSE_WHAT: Readonly<Record<PauseReason, string>> = {
  "restore-suspected":
    "The server paused sync, because it may have been restored from a backup. Its owner must confirm that.",
  "wrong-volume":
    "The server paused sync, because the place where it keeps its files looks wrong or empty. A disk may be missing.",
  "journal-unusable": "The server paused sync, because it can't read its history.",
  "rebuild-running": "The server paused sync while it rebuilds its history.",
  "sequence-exhausted": "The server paused sync. It needs maintenance by its owner.",
  "plain-file-pending":
    "The server paused this vault while it finishes an earlier change to the vault's files.",
};

export const STATUS_EXTRA = {
  place: (vault: string, server: string): string => `"${vault}" on ${server}`,
  checked: (when: string): string => `Checked ${when}.`,
  leftOut: (n: number): string =>
    plural(n, "{n} file is not on this device.", "{n} files are not on this device."),
  lastChecked: (when: string): string => `Last checked ${when}.`,
  notOnDevice: (n: number): string =>
    plural(n, "{n} file is not synced on this device.", "{n} files are not synced on this device."),
  safeToClose: "You can close Obsidian.",
  waitingWhenClosed: (n: number): string =>
    plural(
      n,
      "If you close Obsidian now, {n} change waits on this device until Obsidian is open again.",
      "If you close Obsidian now, {n} changes wait on this device until Obsidian is open again.",
    ),
  alsoNeedsYou: (n: number): string =>
    plural(n, "{n} item also needs attention.", "{n} items also need attention."),
} as const;

/**
 * Why the server does not accept a name, by the reason code of the path rules (`sync-rules`
 * `PathRefusal`). A reason this version does not know adds nothing.
 */
export const REJECTED_WHY: Readonly<Record<string, string>> = {
  "empty-path": "The name is empty.",
  "path-too-long": "The folders and the name together are longer than 1,024 characters.",
  "control-character": "The name or a folder has a character that can't be seen, such as a tab.",
  "not-unicode": "The name or a folder has a broken character.",
  "escapes-vault":
    'The name or a folder has a backslash, starts with a drive letter, or is only "." or "..".',
  "invisible-name": "The name or a folder has nothing that can be seen but dots.",
  "name-too-long":
    "The name or a folder is longer than 255 bytes. That is 255 plain Latin letters, and fewer of other letters.",
};

export const ITEM = {
  collision: (path: string, other: string | null): LabelledText => ({
    label: "Can't sync yet: name already used",
    line: "Kept on this device. Rename one of the two.",
    what:
      other === null
        ? `"${path}" can't be synced, because its name clashes with another file or folder in the vault. Names that differ only in capital letters count as the same.`
        : `"${path}" can't be synced, because the vault already has "${other}". A device may treat the two names as the same.`,
    safe: "Your file stays on this device.",
    todo: "Rename or move one of the two.",
  }),
  rejected: (path: string, reason: string | null = null): LabelledText => ({
    label: "Can't sync yet: name or folder not accepted",
    line: "Kept on this device. Give it another name or folder.",
    what: `"${path}" can't be synced, because the server does not accept its name or its folder. ${REJECTED_WHY[reason ?? ""] ?? ""}`.trim(),
    safe: "Your file stays on this device.",
    todo: "Rename the file, or move it to another folder.",
  }),
  outside: (path: string): LabelledText => ({
    label: "Can't sync yet: folder is not synced",
    line: "Kept on this device. Move it to have it synced.",
    what: `"${path}" is in a place that is never synced: Obsidian's own settings and trash, and files or folders whose name starts with a dot.`,
    safe: "Your file stays on this device.",
    todo: "Move it to another folder if you want it synced.",
  }),
  notRepresentable: (path: string): LabelledText => ({
    label: "Can't sync yet: older plugins can't read it",
    line: "Kept on this device. Update your other devices.",
    what: `The change to "${path}" can't be kept in a form that older plugin versions read.`,
    safe: "Your file stays on this device.",
    todo: "Update the plugin on your other devices. If this lasts, tell the server's owner.",
  }),
  damaged: (path: string): LabelledText => ({
    label: "Can't download yet",
    line: "It arrived damaged. Nothing here was replaced.",
    what: `"${path}" arrived damaged and was not saved.`,
    safe: "Nothing on this device was replaced.",
    todo: "This device tries again when it syncs. If this lasts a day, tell the server's owner.",
  }),
  obstacle: (path: string, other: string | null): LabelledText => ({
    label: "Can't save here yet: something is in the way",
    line: "Nothing here was replaced. Move what is in the way.",
    what:
      other === null
        ? `"${path}" from the server can't be saved here, because another file or folder on this device is in the way.`
        : `"${path}" from the server can't be saved here, because "${other}" on this device is in the way.`,
    safe: "Nothing on this device was replaced.",
    todo: "Rename or move what is in the way. This device then tries again by itself.",
  }),
  obstacleAtTarget: (path: string, target: string): LabelledText => ({
    label: "Can't move yet: a file is in the way",
    line: "Both files are kept. Move or rename yours.",
    what: `The server moved "${path}" to "${target}", but this device has another file there.`,
    safe: "Both files stay where they are on this device.",
    todo: `Rename or move your "${target}".`,
  }),
  unknownBlocked: (path: string): LabelledText => ({
    label: "Can't sync this file yet",
    line: "The plugin changes no file because of it.",
    what: `"${path}" can't be synced, for a reason this version of the plugin does not know.`,
    safe: "The plugin changes no file because of it.",
    todo: "Update the plugin. If that does not help, copy the details and report the problem.",
  }),
  held: (path: string): LabelledText => ({
    label: "Old copy kept on this device",
    line: "Deleted or moved on the server. Kept here.",
    what: `The server deleted or moved "${path}" earlier, and this device still had that old copy.`,
    safe: "The copy stays on this device and is not sent.",
    todo: "Keep it, or remove this copy. If you keep it, it stays in this list. If you edit it, it syncs as a new file.",
  }),
  heldMany: (n: number): LabelledText => ({
    label: plural(n, "{n} old copy kept on this device", "{n} old copies kept on this device"),
    line: "Deleted or moved on the server. Kept here.",
    what: "The server deleted or moved these files earlier, and this device still had the old copies.",
    safe: "The copies stay on this device and are not sent.",
    todo: "Keep them, or remove the copies. Those you keep stay in this list.",
  }),
  missing: (path: string): LabelledText => ({
    label: "Missing on this device",
    line: "No delete was sent for it.",
    what: `"${path}" is gone from this device, and Obsidian reported no delete. Another app or the system may have removed or renamed it.`,
    safe: "This device sent no delete for it.",
    todo: "Download it again, or leave it. If you leave it, it stays in this list. To delete it everywhere, download it again and then delete it in Obsidian.",
  }),
  missingRefused: (path: string): LabelledText => ({
    label: "Missing here: new name not accepted",
    line: "Fix its name first. No delete was sent.",
    what: `"${path}" is gone from this device, and the server did not accept the new name or folder you gave it.`,
    safe: "This device sent no delete for it, and the server keeps the file.",
    todo: 'This file has a second item in this list, which starts with "Can\'t sync yet". Do what it says first. After that, the file can be downloaded again.',
  }),
  missingSkipped: (path: string): LabelledText => ({
    label: "Missing here: in a skipped folder",
    line: "The server has it in a folder skipped here. No delete was sent.",
    what: `"${path}" is gone from this device, and the server now keeps it in a folder that is skipped here.`,
    safe: "This device sent no delete for it, and the server keeps the file.",
    todo: "Sync that folder here again to get the file, or leave it.",
  }),
  deleteHeld: (path: string): LabelledText => ({
    label: "Delete waiting for approval",
    line: "The server asks its owner first. Nothing to do here.",
    what: `The server paused the delete of "${path}" and asks its owner first.`,
    safe: "When the server answered, the file was not deleted.",
    todo: "Nothing to do here. If you are the owner, open the admin page.",
  }),
  deleteHeldMany: (n: number): LabelledText => ({
    label: plural(n, "{n} delete waiting for approval", "{n} deletes waiting for approval"),
    line: "The server asks its owner first. Nothing to do here.",
    what: plural(
      n,
      "The server paused the delete of {n} file and asks its owner first.",
      "The server paused the delete of {n} files and asks its owner first.",
    ),
    safe: "When the server answered, the files were not deleted.",
    todo: "Nothing to do here. If you are the owner, open the admin page.",
  }),
  quarantine: (path: string): LabelledText => ({
    label: "Name not allowed on this device",
    line: "Rename it on another device to get it here.",
    what: `"${path}" can't be saved on this device, because its name is not allowed here.`,
    safe: "It was not saved here, and nothing was deleted.",
    todo: "To get it here, rename it on another device.",
  }),
  placeholder: (path: string, size: number | null, limit: number | null): LabelledText => ({
    label: "Too large for this device",
    line: "Not downloaded here. Nothing was deleted.",
    what:
      size !== null && limit !== null
        ? `"${path}" (${bytes(size)}) is larger than the limit of this device (${bytes(limit)}).`
        : `"${path}" is larger than the limit of this device.`,
    safe: "It was not downloaded here, and nothing was deleted.",
    todo: 'If this device has space, raise "Largest file on this device" in the settings, under Advanced. The file is then downloaded the next time it changes on the server.',
  }),
  excluded: (path: string): LabelledText => ({
    label: "In a skipped folder",
    line: "Not synced on this device. Nothing was deleted.",
    what: `"${path}" is in a folder that is skipped on this device.`,
    safe: "Skipping a folder deletes nothing. A copy that is already here stays.",
    todo: "Change skipped folders, if you want it here.",
  }),
} as const;

export const CHOICE = {
  working: {
    remove: "Checking with the server…",
    download: "Downloading…",
  },
  notConfirmed:
    "Can't check with the server now, so nothing was removed. Try again when this device is online.",
  afterCheck: "Your choice waits until the check of all files ends.",
  needsServer:
    "Not possible now: this device must ask the server first, and it can't reach it. Try again when this device is online.",
} as const;

export const BUTTON = {
  openPanel: "Show items",
  syncNow: "Sync now",
  tryNow: "Try now",
  connect: "Connect to a server",
  connectAgain: "Connect again",
  update: "Check for updates",
  copyDetails: "Copy details",
  serverPage: "Open the admin page",
  serverPageShort: "Open",
  showShort: "Show",
  showFile: "Show file",
  rename: "Rename file",
  renameShort: "Rename",
  keep: "Keep",
  removeCopy: "Remove this copy",
  keepAll: "Keep all",
  removeAll: (n: number): string => plural(n, "Remove {n} copy", "Remove all {n} copies"),
  downloadAgain: "Download again",
  downloadShort: "Download",
  leave: "Leave it",
  downloadAll: (n: number): string => plural(n, "Download {n} file", "Download all {n}"),
  compare: "Compare",
  dismiss: "Dismiss",
  dismissAll: "Dismiss all",
  history: "Open history",
  sendIt: "Send to the server",
  folders: "Change skipped folders",
  test: "Test the connection",
} as const;

export const REMOVE_COPY = {
  title: (path: string): string => `Remove the old copy of "${path}"?`,
  body: [
    "This device asks the server first. The copy is removed only if the server confirms that it holds this version.",
    "Nothing is deleted on the server or on other devices.",
  ],
  titleAll: (n: number): string => plural(n, "Remove {n} old copy?", "Remove all {n} old copies?"),
  bodyAll: [
    "This device asks the server about each copy first. A copy is removed only if the server confirms that it holds that version.",
    "Nothing is deleted on the server or on other devices.",
  ],
} as const;

export const HEADLINE = {
  /** Only when the core says synced and no file is left out on this device. */
  everything: "Everything is synced",
  fullCheck: "Checking. Nothing is deleted.",
  filesOf: (done: number, total: number): string => `${count(done)} of ${count(total)} files`,
  filesNotKnown: "The number of files is not known yet.",
  partOf: (name: string, percent: number): string => `${name}, ${count(percent)}%`,
  offline: "Offline",
  diskFull: "This device is full: sync is paused",
  syncing: "Syncing",
  upload: "Uploading",
  download: "Downloading",
} as const;

/** Conflicts (DESIGN.md 4.3, constitution VI). */
export const CONFLICT = {
  listTitle: "Conflicts",
  listLine: "Each file below has a conflict copy. Both versions are kept until you choose.",
  listLocal:
    "The server could not be asked, so only the conflict copies this device made are listed. Both versions of each are kept.",
  none: "No conflicts. When a file is changed in two places and the changes can't be combined, both versions are kept and listed here.",
  loading: "Looking for conflicts…",
  copyAt: "Conflict copy:",
  madeHere: "made on this device",
  compare: "Compare",
  copyLabel: "Conflict copy",
  keepThisDevice: "Keep this device's version",
  keepCopy: "Keep the conflict copy's version",
  keepServer: "Keep the server's version",
  notConfirmed:
    "Not possible now: the server could not be asked whether it has both versions. Keep both, or try again when this device is online.",
  changed:
    "Not possible now: one of the two files changed on this device and is not on the server yet. Keep both, or try again after it has synced.",
  openInEditor: (path: string): string =>
    `Not possible now: "${path}" is open in the editor. Close it, then try again.`,
  notText:
    "Not possible here: only a note's text can be kept this way. Open both files, and delete the one you do not want in Obsidian.",
  askThisTitle: (path: string): string => `Keep this device's version of "${path}"?`,
  askCopyTitle: (path: string): string => `Keep the conflict copy's version of "${path}"?`,
  askServerTitle: (path: string): string => `Keep the server's version of "${path}"?`,
  askThis: (copy: string): readonly string[] => [
    `The note gets the text of "${copy}". Then "${copy}" is deleted.`,
    "The server keeps both versions in the file's history, and the deleted copy goes to this device's trash. The copy is deleted on your other devices too. The server may ask its owner first.",
  ],
  askServer: (copy: string): readonly string[] => [
    `"${copy}" is deleted. The note stays as the server has it.`,
    "The server keeps the copy's version in the file's history, and the deleted copy goes to this device's trash. The copy is deleted on your other devices too. The server may ask its owner first.",
  ],
  keepBothButton: "Keep both",
  deleteCopy: "Delete the conflict copy",
  done: (path: string, copy: string): string =>
    `"${path}" has the version you chose. "${copy}" was deleted, and its version stays in the server's history.`,
  stale: (path: string): string =>
    `"${path}" or its conflict copy changed meanwhile, so nothing was done. Both versions are kept.`,
} as const;

/** What stands one step away. */
export const MORE = {
  status: "What this means",
  firstSync: "What the first sync does",
  folders: "More about skipped folders",
  removeInstead: "Remove the copies instead",
  conflicts: "Conflicts",
  clash: "Same name as",
  inTheWay: "In the way:",
  files: "Show the files",
  details: "Details",
  support: "Details for support",
} as const;

export const PANEL = {
  sync: "Sync",
  needsYou: "Needs attention",
  information: "For your information",
  notHere: "Not on this device",
  activity: "Activity",
  emptyNeeds: "Nothing needs attention.",
  emptyActivity: "No activity yet. What sync does is listed here.",
} as const;

/** Skipped folders: what skipping does is said before anything is chosen (DESIGN.md 4.4). */
export const FOLDERS = {
  name: "Skipped folders",
  none: "No folders are skipped. Skipping deletes nothing.",
  some: "Not synced on this device. Skipping deletes nothing.",
  more: "Files already on this device stay. They only stop syncing here. Moving a file into a skipped folder is different: it asks the server to delete the file for your other devices.",
  duringCheck:
    "A check of all files runs now. A change here is used before the check writes or sends anything more.",
  add: "Add folder",
  syncAgain: (path: string): string => `Sync "${path}" here again`,
  notHere: (n: number): string =>
    n === 0
      ? "Every file of the server in it is also here."
      : plural(
          n,
          "{n} file on the server is not on this device.",
          "{n} files on the server are not on this device.",
        ),
  gone: "There is no folder of this name in the vault now. Nothing is skipped under it.",
  notSkippable:
    "This folder can't be skipped: it is never synced, or its name is not allowed. Choose another folder.",
  skipped: (path: string): string =>
    `"${path}" is skipped on this device. Nothing was deleted. Its files here stay, and stop syncing.`,
  included: (path: string): string =>
    `"${path}" syncs on this device again. Its files from the server are downloaded. A file here that differs is kept, and both versions are kept.`,
  askTitle: (path: string): string => `Skip "${path}" on this device?`,
  askBody: (n: number): readonly string[] => [
    plural(
      n,
      "{n} change in this folder was not sent yet. It is still sent to the server.",
      "{n} changes in this folder were not sent yet. They are still sent to the server.",
    ),
    "After that, what you change in the folder stays on this device only. Nothing is deleted, here or on the server.",
  ],
  askSkip: "Skip the folder",
  askSkipUnsent: "Skip without sending",
  askKeep: "Keep syncing it",
} as const;

/** This device: its name, and the largest file it takes. */
export const DEVICE = {
  renameTitle: "Rename this device",
  renameLead: "The server's owner sees this name in the list of devices. Your files do not change.",
  nameLabel: "Name of this device",
  rename: "Rename",
  cancel: "Cancel",
  nameEmpty: "Type a name.",
  nameLong: "Use at most 100 characters.",
  nameSigns: "Use only characters you can see.",
  nameOffline:
    "Can't reach the server now, so the name was not changed. Try again when this device is online.",
  nameNotSupported:
    "This server is older than the plugin and can't rename a device from here. Its owner can update the server, or rename this device on the admin page.",
  nameRefused: "The server did not accept the name now, so it was not changed. Try again later.",
  renamed: (name: string): string => `This device is now called "${name}".`,
  limitTitle: "Largest file on this device",
  limitLead: (phone: boolean): string =>
    phone
      ? "Files larger than this are not downloaded to this device. They stay on the server, and are listed under Not on this device. The largest size offered is the largest file a phone can open."
      : "Files larger than this are not downloaded to this device. They stay on the server, and are listed under Not on this device.",
  limitKept:
    "Files already here stay, and changes made here are sent as before. Nothing is deleted.",
  limitRaised:
    "A higher limit does not download files at once. A file listed as too large is downloaded the next time it changes on the server.",
  limitNow: "This is the limit now.",
  noLimit: "No limit",
  limitSet: (limit: string | null): string =>
    limit === null
      ? "This device now downloads files of any size. Nothing was deleted."
      : `Files larger than ${limit} are not downloaded here from now on. Nothing was deleted.`,
} as const;

/** Words of Obsidian's own controls. */
export const NATIVE = {
  understand: "I understand",
  shortcuts: "Keyboard shortcuts",
  singleKeys: "Use single keys",
  close: "Close",
  settings: "Open settings",
  folders: "Folders",
  advanced: "Advanced",
  chooseFolder: "Choose or type a folder to skip. Skipping deletes nothing.",
  connected: (when: string): string => `Connected ${when}.`,
  undo: "Undo",
  aboutStatus: "What this means",
  viewTitle: "Sync",
} as const;
