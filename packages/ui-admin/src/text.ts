/**
 * The words of the server's pages, in one place. Whole sentences only. Every state says what
 * happened, what is kept, and what to do, and says only what the server knows: what it holds, what
 * it committed, and what a device told it the last time.
 */
import { plural, type StateText } from "@obsidockd/ui";
import type { AlertKind, AppAlertKind, FindingCategory, HoldReason } from "./facts.js";

export interface TitledText extends StateText {
  readonly title: string;
  /** The one short reason under the title: what is kept, or who acts. It names no file. */
  readonly line: string;
}

const NONE = "Nothing to do.";

export const HOLD: Readonly<Record<HoldReason, TitledText>> = {
  "restore-suspected": {
    title: "Sync is paused. This server may have been restored from a backup.",
    line: "No device can sync until you confirm. Nothing is overwritten.",
    what: "A device knows of changes that this server has no record of.",
    safe: "No device can sync until you confirm, so nothing can be overwritten.",
    todo: "Confirm the restore. Each device then compares all its files with the server, and that check deletes nothing.",
  },
  "wrong-volume": {
    title: "Sync is paused. The storage folder looks wrong or empty.",
    line: "The server writes nothing while sync is paused.",
    what: "The server does not find the storage it used before.",
    safe: "The server writes nothing while sync is paused.",
    todo: "Check the disk and the container's volume. If this folder is the right one, tell the server to use it.",
  },
  "journal-unusable": {
    title: "Sync is paused. The server can't read its history.",
    line: "The server writes nothing. The vault folder stays as it is.",
    what: "The history is missing or damaged.",
    safe: "The server writes nothing while sync is paused. The files in the vault folder stay as they are.",
    todo: "Follow the recovery steps.",
  },
  "rebuild-running": {
    title: "Sync is paused while the history is rebuilt.",
    line: "The rebuild deletes no file. Sync continues when it ends.",
    what: "A rebuild of the history is running.",
    safe: "The rebuild deletes no file.",
    todo: "Nothing to do. Sync continues when the rebuild ends. Each device then compares all its files with the server.",
  },
  "sequence-exhausted": {
    title: "Sync is paused. The server needs maintenance.",
    line: "Every recorded change is kept.",
    what: "The server can't record new changes.",
    safe: "Every recorded change is kept. Devices keep the changes they have not sent.",
    todo: "Follow the recovery steps.",
  },
};

export const BANNER = {
  devicesWait: {
    title: "Devices are waiting for you.",
    line: "They keep their files and unsent changes.",
    what: "After a restore, the devices that were connected before it wait until you confirm the list.",
    safe: "A device that waits keeps its files and its unsent changes.",
    todo: "Remove any device you no longer trust. Then confirm the device list.",
  } satisfies TitledText,
  vaultClosed: (name: string): TitledText => ({
    title: `Vault "${name}" is paused.`,
    line: "Nothing is lost. The server keeps trying.",
    what: "The server could not finish a change to the files in the vault folder.",
    safe: "The change is recorded in the history. Devices keep the changes they have not sent.",
    todo: "Check the folder's permissions and the disk space. The server keeps trying.",
  }),
  unknownHold: {
    title: "Sync is paused.",
    line: "The server takes no changes while sync is paused.",
    what: "The server paused sync for a reason this page does not know.",
    safe: "The server takes no changes while sync is paused.",
    todo: "Look in the server's log, and report the problem.",
  } satisfies TitledText,
} as const;

export const DEVICE = {
  suspended: (): TitledText => ({
    title: "Waiting for you",
    line: "It keeps its files. Confirm the device list.",
    what: "This device was connected before a restore, so it is waiting for you.",
    safe: "It keeps its files and its unsent changes.",
    todo: "Confirm the device list, or remove the device.",
  }),
  beyondRetention: (): TitledText => ({
    title: "Away too long",
    line: "When it is back, it checks all its files. Nothing is deleted.",
    what: "This device last synced before the oldest change the server still lists.",
    safe: "When it comes back, it compares every file with the server. That check deletes nothing.",
    todo: "Open Obsidian on it, or remove it if you no longer use it.",
  }),
  behind: (lag: number | null, queue: number): TitledText => ({
    title: "Behind",
    line: "Open Obsidian on it. Its changes wait on the server.",
    what:
      lag !== null && lag > 0
        ? plural(
            lag,
            "This device is {n} change behind and has not moved forward for 24 hours or more.",
            "This device is {n} changes behind and has not moved forward for 24 hours or more.",
          )
        : plural(
            queue,
            "This device reported {n} change to send, and none has arrived for 24 hours or more.",
            "This device reported {n} changes to send, and none has arrived for 24 hours or more.",
          ),
    safe: "The changes it has not received are still on the server.",
    todo: "Open Obsidian on that device and look at its sync status.",
  }),
  lagging: (lag: number): TitledText => ({
    title: plural(lag, "{n} change behind", "{n} changes behind"),
    line: "It can catch up when Obsidian is open on it.",
    what: plural(
      lag,
      "{n} change came after this device last synced.",
      "{n} changes came after this device last synced.",
    ),
    safe: "The changes it has not received are still on the server.",
    todo: "Nothing to do. It can catch up when Obsidian is open on it.",
  }),
  upToDate: (): TitledText => ({
    title: "Up to date",
    line: "It had every change when it last synced.",
    what: "This device had every change when it last synced, and none came after.",
    safe: "Nothing on the server waits for it.",
    todo: NONE,
  }),
  notKnown: (): TitledText => ({
    title: "Not known yet",
    line: "It may be in its first sync. That deletes nothing.",
    what: "This device has not said yet which changes it has. It may be in its first sync, or checking all its files.",
    safe: "The first sync and the check delete nothing.",
    todo: "Nothing to do. If this stays for a day, open Obsidian on that device.",
  }),
  neverSeen: (): TitledText => ({
    title: "Connected, has not synced yet",
    line: "Its first sync begins when it is started in Obsidian on that device.",
    what: "This device is connected, and has not synced yet.",
    safe: "The server changed nothing on the device.",
    todo: "In Obsidian on that device, start the first sync.",
  }),
  /** An older entry of a device that was connected again. */
  replaced: (newer: string): TitledText => ({
    title: "Connected again",
    line: "Connected again as a new entry. This older one can be removed.",
    what: `This device was connected again, as "${newer}". This entry is the one from before.`,
    safe: "Removing this entry changes nothing on the device and deletes no file.",
    todo: "Remove this older entry.",
  }),
} as const;

/**
 * The last refusal of a device. The record keeps no time, and a later success does not clear it, so
 * these say "the last refusal" and never "now".
 */
export const REFUSED: Readonly<Record<string, string>> = {
  "version-unsupported":
    "Last refusal: its version and the server's did not work together. It may have been updated since. If it is behind, update the plugin on that device.",
  "envelope-unsupported":
    "Last refusal: it sent a request this server can't read. It may have been updated since. If it is behind, update the plugin on that device.",
  "not-authorized":
    "Last refusal: the server did not accept it. If it does not sync, connect it again on that device.",
  "device-suspended":
    "Last refusal: it waited for you to confirm the device list. It may have synced since.",
  "sync-unavailable": "Last refusal: sync was paused. It may have synced since.",
  "identity-conflict":
    "Last refusal: it was not the copy the server knows, or it sent sync data the server does not recognise. If it does not sync, connect it again on that device.",
  "cursor-outside-history":
    "Last refusal: it knew of changes the server had no record of. It may have synced since.",
  "cold-start-violation":
    "Last refusal: an unexpected problem during a check of all files. If it does not sync, copy the details on that device and report the problem.",
};
export const REFUSED_CHECK =
  "Last refusal: it was told to compare all its files with the server. It may have done so since. That check deletes nothing.";
export const REFUSED_NOTHING: readonly string[] = ["request-duplicate"];

export const ITEMS_THERE = (n: number): string =>
  plural(
    n,
    "It reported {n} item that needs attention on it. Open Obsidian on that device to see it.",
    "It reported {n} items that need attention on it. Open Obsidian on that device to see them.",
  );

/** A problem the device named that is no refusal of this server. Its code is for support alone. */
export const PROBLEM_THERE =
  "It reported a problem of its own when it last synced. Open Obsidian on that device: its sync status says what happened and what to do.";

export const ALERT: Readonly<
  Record<
    AlertKind,
    (names: {
      readonly vault: string;
      readonly device: string;
      readonly path: string;
      readonly cause: string | null;
      readonly edited: number | null;
      readonly created: number | null;
    }) => TitledText
  >
> = {
  quota: ({ vault }) => ({
    title: "The vault reached its storage limit",
    line: "The device keeps the change and tries again.",
    what: `${vault} reached its storage limit, so a change was not taken.`,
    safe: "The device keeps that change and tries again. No history was removed.",
    todo: "Free space or raise the limit.",
  }),
  "plain-file-failure": ({ path, cause }) => ({
    title: "A file could not be written to the vault folder",
    line: "The change is recorded. Nothing was overwritten.",
    what:
      cause === "disk-changed"
        ? `${path} was changed in the vault folder at the same time, so the server did not write over it.`
        : `The server could not write ${path} to the vault folder.`,
    safe: "The change is recorded in the history. Nothing was overwritten.",
    todo: "Check the folder's permissions and the disk space. The server keeps trying.",
  }),
  "restore-suspected": () => ({
    title: "The server may have been restored from a backup",
    line: "No device can sync until you confirm.",
    what: "A device knows of changes that this server has no record of, so sync was paused.",
    safe: "No device can sync until you confirm, so nothing can be overwritten.",
    todo: "Confirm the restore.",
  }),
  "unverified-value": ({ device }) => ({
    title: "A device sent sync data the server does not recognise",
    line: "The server refused it and used nothing of it.",
    what: `${device} sent sync data this server did not make, and the server refused it.`,
    safe: "Nothing from that request was used. The device is told to compare all its files, and that check deletes nothing.",
    todo: "If you do not know why, remove the device and connect it again.",
  }),
  "superseded-lineage": ({ device }) => ({
    title: "Two copies of a device tried to sync",
    line: "The second copy was refused. It keeps its files.",
    what: `A second copy of ${device} asked to sync, and the server refused it. This happens after a backup is restored or a device is copied.`,
    safe: "Nothing from the refused copy was used. It keeps its files.",
    todo: "Connect that copy again on its device. If you do not know it, remove the device.",
  }),
  "lineage-replaced": ({ device }) => ({
    title: "A device started fresh",
    line: "It checks all its files. Nothing is deleted.",
    what: `${device} started again with fresh sync data. This is normal after the app was reinstalled or its storage was cleared.`,
    safe: "It compares all its files with the server, and that check deletes nothing.",
    todo: "Nothing to do. If you did not expect it, remove the device.",
  }),
  "sequence-exhausted": ({ vault }) => ({
    title: "The server needs maintenance",
    line: "Every recorded change is kept.",
    what: `${vault} can't record new changes, so sync was paused.`,
    safe: "Every recorded change is kept.",
    todo: "Follow the recovery steps.",
  }),
  "wrong-volume": () => ({
    title: "The storage folder looks wrong or empty",
    line: "The server writes nothing while sync is paused.",
    what: "The server did not find the storage it used before, so sync was paused.",
    safe: "The server writes nothing while sync is paused.",
    todo: "Check the disk and the container's volume.",
  }),
  "journal-unusable": () => ({
    title: "The server can't read its history",
    line: "The server writes nothing while sync is paused.",
    what: "The history is missing or damaged, so sync was paused.",
    safe: "The server writes nothing while sync is paused.",
    todo: "Follow the recovery steps.",
  }),
  "commit-recheck-exhausted": ({ vault }) => ({
    title: "A change had to wait",
    line: "Nothing was replaced.",
    what: `A change in ${vault} could not be recorded, because the same files kept changing.`,
    safe: "Nothing was recorded for it and nothing was replaced.",
    todo: "Nothing to do if a device sent it: the device tries again. If you made it here, do it again.",
  }),
  "disk-changes-held": ({ vault, edited, created }) => ({
    title: "Many files changed in the vault folder",
    line: "They are not synced. Devices get the versions from before.",
    what:
      edited === null || created === null
        ? `Many files were changed directly in the folder of ${vault}.`
        : `${plural(edited + created, "{n} file was", "{n} files were")} changed directly in the folder of ${vault}.`,
    safe: "These changes are not synced. Devices keep getting the versions from before.",
    todo: "Look at them under Decisions, and choose.",
  }),
  "conflict-copy-paths-exhausted": ({ path }) => ({
    title: "A conflict copy could not be named",
    line: "The server replaced nothing.",
    what: `The server tried 16 names for a conflict copy of ${path}, and all were taken.`,
    safe: "The server replaced nothing.",
    todo: "Rename or move files in that folder.",
  }),
};

const AUTHENTICATOR_SAFE =
  "Devices kept syncing, and no note, history or paired device was changed. Browsers that were signed in stayed signed in.";

/** `at` is the exact time. `cause` is what stood in for the password, or where it was done. */
export const APP_ALERT: Readonly<
  Record<
    AppAlertKind,
    (names: { readonly at: string; readonly cause: string | null }) => TitledText
  >
> = {
  "password-reset": ({ at, cause }) => ({
    title: "The admin password was reset",
    line: `It was reset on ${at}.`,
    what:
      cause === "server-code"
        ? `On ${at} a new password was chosen with a code from the server. The recovery codes from before stopped working.`
        : cause === "recovery-code"
          ? `On ${at} a new password was chosen with a recovery code. That code is used up.`
          : cause === "passkey"
            ? `On ${at} a new password was chosen after a sign-in with a passkey, without the old one.`
            : `On ${at} a new password was chosen without the old one.`,
    safe: "Every browser was signed out. Devices kept syncing, and no note, history or paired device was changed.",
    todo: "If this was you, there is nothing to do. If not, change the password and make new recovery codes under Settings, then check who can reach the server.",
  }),
  "authenticator-on": ({ at }) => ({
    title: "The authenticator app was turned on",
    line: `Signing in asks for its code since ${at}.`,
    what: `On ${at} an authenticator app was turned on for the admin. Signing in now asks for its 6-digit code after the password.`,
    safe: AUTHENTICATOR_SAFE,
    todo: "If this was you, there is nothing to do. If not, turn it off under Settings with a recovery code, change the password, and choose Sign out everywhere.",
  }),
  "authenticator-replaced": ({ at }) => ({
    title: "Another authenticator app was set up",
    line: `It took the place of the one before on ${at}.`,
    what: `On ${at} another authenticator app took the place of the one before. Codes of the earlier app no longer work.`,
    safe: AUTHENTICATOR_SAFE,
    todo: "If this was you, there is nothing to do. If not, set it up again under Settings with a recovery code, change the password, and choose Sign out everywhere.",
  }),
  "authenticator-off": ({ at, cause }) => ({
    title: "The authenticator app was turned off",
    line: `Signing in needs the password alone since ${at}.`,
    what:
      cause === "server-code"
        ? `On ${at} the authenticator app was turned off, because the password was reset with a code from the server. Signing in needs the password alone now.`
        : cause === "settings"
          ? `On ${at} the authenticator app was turned off under Settings. Signing in needs the password alone now.`
          : `On ${at} the authenticator app was turned off. Signing in needs the password alone now.`,
    safe: AUTHENTICATOR_SAFE,
    todo: "If this was you, there is nothing to do. You can turn it on again under Settings. If not, change the password, turn it on again, and check who can reach the server.",
  }),
  "passkey-added": ({ at }) => ({
    title: "A passkey was added",
    line: `It signs in without the password since ${at}.`,
    what: `On ${at} a passkey was added for the admin. Whoever holds it signs in with it alone, without the password.`,
    safe: AUTHENTICATOR_SAFE,
    todo: "If this was you, there is nothing to do. If not, remove it under Settings, change the password, and choose Sign out everywhere.",
  }),
  "passkey-removed": ({ at, cause }) => ({
    title: cause === "server-code" ? "Every passkey was removed" : "A passkey was removed",
    line: `It no longer signs in since ${at}.`,
    what:
      cause === "server-code"
        ? `On ${at} every passkey was removed, because the password was reset with a code from the server. None of them signs in any more.`
        : cause === "settings"
          ? `On ${at} a passkey was removed under Settings. It no longer signs in.`
          : `On ${at} a passkey was removed. It no longer signs in.`,
    safe:
      cause === "server-code"
        ? "Devices kept syncing, and no note, history or paired device was changed."
        : AUTHENTICATOR_SAFE,
    todo: "If this was you, there is nothing to do. You can add a passkey again under Settings. If not, change the password, and check who can reach the server.",
  }),
  "passkey-refused": ({ at }) => ({
    title: "A passkey was refused, because it may have been copied",
    line: `Nobody was signed in by it on ${at}.`,
    what: `On ${at} a passkey gave a right answer with a count that was lower than one it gave before. That happens when a second copy of the passkey is in use, so the server refused it.`,
    safe: "Nobody was signed in by it. Devices kept syncing, and no note, history or paired device was changed.",
    todo: "If you put this passkey back from a backup of its device, remove it under Settings and add it again. If not, remove it, change the password, and choose Sign out everywhere.",
  }),
};

export const UNKNOWN_ALERT: TitledText = {
  title: "The server reports something this page does not know",
  line: "This page changed nothing because of it.",
  what: "The server sent a message of a kind this page does not know.",
  safe: "This page changed nothing because of it.",
  todo: "Look in the server's log, and report the problem.",
};

export const FINDING: Readonly<Record<FindingCategory, (path: string) => TitledText>> = {
  "genuine-edit": (path) => ({
    title: "Changed in the server folder",
    line: "Not synced. The vault keeps its last version.",
    what: `"${path}" was changed in the server folder, outside Obsidian.`,
    safe: "The vault keeps its last version.",
    todo: "Use the version in the server folder, or leave it as it is.",
  }),
  "new-file": (path) => ({
    title: "New in the server folder",
    line: "Not synced. The file stays where it is.",
    what: `"${path}" was added in the server folder.`,
    safe: "The file stays where it is. No other file was changed.",
    todo: "Use the version in the server folder, or leave it as it is.",
  }),
  "restored-old-copy": (path) => ({
    title: "Old version put back",
    line: "The server puts the current one back.",
    what: `An older version of "${path}" appeared in the server folder, for example from a file backup. The server puts the current one back.`,
    safe: "The older version is in the history.",
    todo: "Nothing to do. If you want the older one, use the version in the server folder.",
  }),
  missing: (path) => ({
    title: "Missing from the server folder",
    line: "Nothing was deleted. The vault keeps its last version.",
    what: `"${path}" is gone from the server folder.`,
    safe: "The server made no delete of it. The vault keeps its last version.",
    todo: "Restore it from the history, or delete it. A delete may be held for you to review.",
  }),
  unreadable: (path) => ({
    title: "Can't be read",
    line: "The vault keeps its last version.",
    what: `"${path}" in the server folder can't be read.`,
    safe: "The vault keeps its last version.",
    todo: "Check the file's permissions and the disk.",
  }),
  emptied: (path) => ({
    title: "Empty in the server folder",
    line: "The vault keeps its last version.",
    what: `"${path}" is now empty in the server folder.`,
    safe: "The vault keeps its last version.",
    todo: "Leave it as it is. If it should be empty, use the version in the server folder.",
  }),
  symlink: (path) => ({
    title: "Is a link",
    line: "The server does not follow it.",
    what: `"${path}" in the server folder is a link to another place, not a file. The server does not follow it.`,
    safe: "The vault keeps the version it had, if it had one.",
    todo: "Replace the link with a real file.",
  }),
  "canonical-collision": (path) => ({
    title: "Same name twice",
    line: "Both stay. Rename one of them.",
    what: `The server folder has another file whose name counts as the same as "${path}".`,
    safe: "Both files stay where they are in the folder.",
    todo: "Rename one of them.",
  }),
};

export const FINDING_ENDED = {
  applied: {
    title: "Server folder version used",
    line: "The version from before is in the history.",
    what: "The version in the server folder was recorded as a new version, or as a conflict copy if the file had changed.",
    safe: "The version from before is in the history.",
    todo: NONE,
  },
  resolved: {
    title: "Ended by itself",
    line: "This page changed nothing.",
    what: "The folder and the vault no longer differ here.",
    safe: "This page changed nothing.",
    todo: NONE,
  },
} as const satisfies Readonly<Record<string, TitledText>>;

export const FINDING_UNAVAILABLE: Readonly<Record<string, string>> = {
  "file-missing": "The version in the server folder can't be used: the file is missing.",
  "file-unreadable": "The version in the server folder can't be used: the file can't be read.",
  "symbolic-link": "The version in the server folder can't be used: it is a link.",
  "canonical-collision":
    "The version in the server folder can't be used: another file has the same name.",
  "content-unavailable":
    "The version in the server folder can't be used: its content is no longer available.",
};
export const FINDING_UNAVAILABLE_OTHER =
  "The version in the server folder can't be used, for a reason this page does not know.";

export const DELETE = {
  pending: (device: string, n: number): TitledText => ({
    title: plural(n, `${device} asked to delete {n} file`, `${device} asked to delete {n} files`),
    line: "Nothing has been deleted. There is no time limit.",
    what: plural(
      n,
      "The server paused this delete and asks you first.",
      "The server paused these deletes and asks you first.",
    ),
    safe: "Nothing has been deleted on the server.",
    todo: "Restore the files, delete them, or decide later. There is no time limit.",
  }),
  accepted: (n: number): TitledText => ({
    title: plural(n, "{n} file deleted", "{n} files deleted"),
    line: "They are under Deleted files, and can be restored.",
    what: "The delete is recorded. Devices remove the files the next time they sync.",
    safe: "The files are under Deleted files. Every version of them is kept.",
    todo: "Nothing to do. If it was a mistake, restore them under Deleted files.",
  }),
  "accepted-stale": (n: number): TitledText => ({
    title: plural(n, "{n} file kept", "{n} files kept"),
    line: "It had changed, so it was kept.",
    what: "The file had changed after the delete was asked, so the delete was not applied.",
    safe: "The changed file was kept. Nothing was deleted.",
    todo: NONE,
  }),
  restored: (n: number): TitledText => ({
    title: plural(n, "{n} file restored", "{n} files restored"),
    line: "Nothing was deleted on the server.",
    what: "The delete was cancelled. The device gets the file back the next time it syncs.",
    safe: "Nothing was deleted on the server.",
    todo: NONE,
  }),
  held: "Not possible while sync is paused. Nothing was changed.",
} as const;

/** `server-core` `ActionRefusalReason`, in words. A test compares the list with its source. */
export const REFUSAL: Readonly<Record<string, StateText>> = {
  "not-implemented": {
    what: "This server does not do that.",
    safe: "Nothing was changed.",
    todo: "Update the server, then try again.",
  },
  "server-held": {
    what: "This can't be done while sync is paused.",
    safe: "Nothing was changed.",
    todo: "Look at the message at the top of the page first.",
  },
  "not-held": {
    what: "Sync is not paused for that reason any more.",
    safe: "Nothing was changed.",
    todo: "Load the page again.",
  },
  "base-required": {
    what: "The page did not say which version you saw.",
    safe: "Nothing was changed.",
    todo: "Load the page again, look, and choose again.",
  },
  "head-required": {
    what: "The page did not say which state of the vault you saw.",
    safe: "Nothing was changed.",
    todo: "Load the page again, look, and choose again.",
  },
  "content-required": {
    what: "The change had no content, or no new place.",
    safe: "Nothing was changed.",
    todo: "Try again. If it stays, report the problem.",
  },
  "target-required": {
    what: "The page did not say which item it meant.",
    safe: "Nothing was changed.",
    todo: "Load the page again and choose again.",
  },
  "unknown-target": {
    what: "That item is not there any more.",
    safe: "Nothing was changed.",
    todo: "Load the page again.",
  },
  "not-pending": {
    what: "This was already decided.",
    safe: "Nothing more was changed.",
    todo: "Load the page again to see the decision.",
  },
  "finding-not-open": {
    what: "This difference has ended, or was already used.",
    safe: "Nothing more was changed.",
    todo: "Load the page again.",
  },
  "finding-unusable": {
    what: "The version in the server folder can't be used.",
    safe: "Nothing was changed.",
    todo: "The reason is next to the file.",
  },
  "content-unavailable": {
    what: "The content of that version is no longer kept.",
    safe: "Nothing was changed. The current version stays.",
    todo: "Choose another version.",
  },
  "not-committed": {
    what: "The server did not take the change, because the files had changed.",
    safe: "Nothing was changed.",
    todo: "Load the page again, look, and choose again.",
  },
  "copy-path-exhausted": {
    what: "The server found no free name for a conflict copy.",
    safe: "Nothing was changed.",
    todo: "Rename or move files in that folder. Then try again.",
  },
  "commit-recheck-exhausted": {
    what: "The same files kept changing while the server tried.",
    safe: "Nothing was changed.",
    todo: "Try again.",
  },
  "sequence-exhausted": {
    what: "The server can't record new changes.",
    safe: "Nothing was changed. Every recorded change is kept.",
    todo: "Follow the recovery steps.",
  },
  "not-representable": {
    what: "The change can't be kept in a form that older plugin versions read.",
    safe: "Nothing was changed.",
    todo: "Update the plugin on your devices. Then try again.",
  },
  "operation-id-reused": {
    what: "The server has another record for this change.",
    safe: "Nothing was changed.",
    todo: "Try again. If it stays, report the problem.",
  },
  "job-running": {
    what: "A restore of this vault is still running.",
    safe: "Nothing more was changed.",
    todo: "Wait until it has finished. Then try again.",
  },
  "not-in-history": {
    what: "The undo point is from before the server itself was restored.",
    safe: "Nothing was changed.",
    todo: "This restore can't be undone. Restore single files from their history.",
  },
  "undo-point-in-use": {
    what: "A restore that is still running needs this undo point.",
    safe: "Nothing was changed.",
    todo: "Wait until it has finished. Then try again.",
  },
};

export const UNKNOWN_REFUSAL: StateText = {
  what: "The server refused, for a reason this page does not know.",
  safe: "The server answered that it did not do it.",
  todo: "Load the page again. If it stays, report the problem.",
};

export const PAGE_PROBLEM = {
  "cant-load": {
    what: "Can't load this list.",
    safe: "Nothing was changed.",
    todo: "Choose Try again.",
  },
  "connection-lost": {
    what: "Lost the connection to the server. This page shows what was loaded before.",
    safe: "It is not known whether the last action was done.",
    todo: "Choose Try again, and look at the state again before you repeat an action.",
  },
  "out-of-date": {
    what: "Something changed while you were looking, so this page was out of date.",
    safe: "Nothing was changed by your action.",
    todo: "Load the page again, look, and choose again.",
  },
  "signed-out": {
    what: "You were signed out.",
    safe: "Nothing was changed.",
    todo: "Sign in to continue.",
  },
  "not-found": {
    what: "This page does not exist. The file may have been moved.",
    safe: "Nothing was changed.",
    todo: "Look for the file in History.",
  },
} as const satisfies Readonly<Record<string, StateText>>;
export type PageProblem = keyof typeof PAGE_PROBLEM;
