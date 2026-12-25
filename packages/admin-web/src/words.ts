/**
 * The words that only this page has. The words of every state are in `ui-admin`, and both are whole
 * sentences, ready to be translated. Nothing here promises what the server does not do.
 */
import { type IconName, plural, type StateText } from "@obsidockd/ui";
import type { ActivityKind } from "./data/facts.js";

export const PAGES = {
  overview: "Overview",
  devices: "Devices",
  vaults: "Vaults",
  decisions: "Decisions",
  conflicts: "Conflicts",
  deleted: "Deleted files",
  history: "History",
  alerts: "Alerts",
  health: "Health and backup",
  settings: "Settings",
} as const;
export type PageName = keyof typeof PAGES;

export const NOT_OFFERED: StateText & { readonly title: string } = {
  title: "The server is running, but its admin page is off.",
  what: "The server answers, but it does not offer the admin page to a browser.",
  safe: "Sync does not depend on the admin page. Nothing was changed.",
  todo: "Update the server. Until then, manage it with its command on the machine it runs on.",
};

/** The exact words for the command line. Shown only under "Details for support". */
export const NOT_OFFERED_DETAILS: readonly string[] = [
  "itsyncs status shows what each vault holds.",
  "itsyncs attention shows what waits for you.",
  "itsyncs devices lists the devices, and itsyncs pair makes a connect code.",
];

export const LOCKED: StateText & { readonly title: string } = {
  title: "The admin's data on the server is gone or damaged.",
  what: "This page opens for nobody until it is put right on the server.",
  safe: "Devices sync on. Notes, history and connected devices were not changed.",
  todo: "Put the admin page's data back from a backup of the data folder. With no backup, the guide has the steps to choose a new password.",
};

/** The file and the setting, by their names. Shown only under "Details for support". */
export const LOCKED_DETAILS: readonly string[] = [
  "The admin page's data is the file db/admin.sqlite in the data folder.",
  'The guide: "The admin\'s data is gone or damaged". The server is started once with ITSYNCS_RESET_ADMIN=yes, and you choose a new password.',
  "The log says admin-data-missing or admin-data-unusable.",
];

export const ACCOUNT = {
  lead: "Signing out ends nothing but this page. Devices sync on.",
  changeLead:
    "Every other browser that is signed in must sign in again. Devices do not need the password.",
  changed: "The password was changed. Other browsers must sign in again.",
  notKnown:
    "The server gave no answer. It is not known whether the password was changed. Sign in again to see.",
  notSignedOut:
    "The server gave no answer, so this browser may still be signed in. Nothing else was changed. Try again.",
  everywhereTitle: "Sign out in every browser?",
  everywhere: "Every browser, this one too, must sign in again. Devices sync on.",
  reset: "The new password is set. Every other browser must sign in again.",
} as const;

/** Recovery codes: saving a new set, and how many are left. */
export const CODES = {
  title: "Save your recovery codes",
  lead: "If you forget the password, one of these codes lets you choose a new one. Each code works once.",
  where:
    "Keep them where you find them without this server: in a password manager, or on paper. They are shown only now.",
  makes: "This makes 10 new codes. Codes you were shown before stop working.",
  show: "Show my recovery codes",
  password: {
    label: "Password",
    needed:
      "The server asks for your password again before it shows new codes, because it was last given more than 5 minutes ago.",
    empty: "Type your password.",
  },
  list: "Your recovery codes",
  made: (when: string): string => `ItSyncs recovery codes, made on ${when}`,
  copied: "The 10 codes are copied.",
  file: "itsyncs-recovery-codes.txt",
  fileNotes: [
    "Each code works once.",
    'On the sign-in page choose "Forgot password?", then type one code and a new password.',
    `If the authenticator app is on and you can't use it: type your password, choose "I can't use my authenticator app", then type one code.`,
    "Capital letters, spaces and dashes do not matter.",
  ],
  typeBack: {
    label: "Type one of the codes",
    help: "This checks that you have them. It does not use the code up. Capital letters, spaces and dashes do not matter.",
    empty: "Type one of the codes from the list above.",
    wrong: "That is not one of these codes. Compare it with the list above, and try again.",
    noAnswer:
      "The server gave no answer, so the codes are not marked as saved yet. They are still valid. Try again.",
  },
  done: "I have saved them",
  saved: "Your recovery codes are saved.",
  notMade:
    "The server gave no answer. It is not known whether new codes were made. Try again: that makes a fresh set, and any older one stops working.",
  left: (left: number, total: number): string =>
    left === 0
      ? "No recovery code is left."
      : plural(
          left,
          `{n} of ${total} recovery codes is left.`,
          `{n} of ${total} recovery codes are left.`,
        ),
  few: "Make new ones soon. Without a code, a forgotten password needs a command on the server.",
  fewBadge: "Few left",
  noneBadge: "None left",
  about: "A recovery code lets you choose a new password when you forgot yours. Each works once.",
  new: {
    button: "Make new recovery codes…",
    title: "New recovery codes",
    lead: "This makes 10 new codes. The codes you have now stop working at once.",
    act: "Make new codes",
    replaced: "Your new recovery codes are saved. The old ones no longer work.",
    closeTitle: "Close without saving these codes?",
    closeBody: [
      "The codes from before already stopped working.",
      "If you close now, these codes are thrown away, and the page asks you to save a new set before you go on.",
    ],
    stay: "Back to the codes",
    close: "Close anyway",
  },
  gate: {
    none: "You have no recovery codes yet. One of them lets you choose a new password when you forget yours. Save them before you go on.",
    again:
      "The recovery codes that were made last were not typed back, so they may not be saved. This makes 10 new ones, and the earlier ones stop working.",
    safe: "Devices sync on while you do this.",
  },
} as const;

/** The authenticator app: turning it on, its 6-digit code, and what to do without it. */
export const AUTHENTICATOR = {
  name: "Authenticator app",
  badge: { on: "On", off: "Off" },
  aboutOff:
    "With it, signing in needs your password and a 6-digit code from an app on your phone. Somebody who learns the password alone does not get in.",
  aboutOn: "Signing in asks for your password, and then for the 6-digit code the app shows.",
  since: (when: string): string => `It is on since ${when}.`,
  buttons: {
    setUp: "Set up an authenticator app…",
    replace: "Use another app or phone…",
    off: "Turn it off…",
  },
  setup: {
    title: "Set up an authenticator app",
    titleReplace: "Use another app or phone",
    loading: "The key for the app is on its way.",
    notLoaded: "The server gave no answer, so there is no key yet. Nothing was changed. Try again.",
    tryAgain: "Try again",
    apps: "Any authenticator app works, for example Aegis, Google Authenticator or Microsoft Authenticator, and most password managers.",
    replaceLead:
      "The app you use now keeps working until the new one has shown its first code. From then on, only the new one works.",
    noCodes:
      "No recovery code is left. Without one, a lost phone means a command on the server. Make new recovery codes under Settings first.",
    group: "What the authenticator app needs",
    scan: "In the app, choose to add an account, and scan this code.",
    qr: "QR code that sets up the authenticator app. The key below it does the same.",
    cantScan: "Can't scan it?",
    open: "Open in an authenticator app",
    openHelp: "For an app on the device you are reading this on.",
    key: "Key",
    keyHelp: (name: string): string =>
      `Or type this key into the app. Spaces do not matter. As its name, use ItSyncs and ${name}. If the app asks for a type, choose "time-based".`,
    copy: "Copy the key",
    copied: "The key is copied.",
    codeLabel: "6-digit code from the app",
    codeHelp:
      "Type the code the app shows now. That checks that the app has the key, and turns it on. Until then nothing changes.",
    empty: "Type the 6 digits the app shows.",
    act: "Turn it on",
    expired:
      "This key waited too long, so the server no longer takes it. Nothing was changed. Start again with a new key.",
    again: "Show a new key",
    done: "The authenticator app is on. From the next sign-in on, the page asks for its code after the password.",
    replaced: "The new app is the one that counts now. Codes of the earlier one no longer work.",
    keep: (left: number): string =>
      left === 0
        ? "No recovery code is left. Make new ones under Settings: without the app, a recovery code is what gets you in."
        : `If you can't use the app one day, a recovery code gets you in. You have ${left} left.`,
    others:
      "Browsers that are signed in now stay signed in. To end them, choose Sign out everywhere under Settings.",
    finish: "Done",
    closeTitle: "Close before the app is turned on?",
    closeBody:
      "Nothing was changed yet: the authenticator app stays off. If you added the key to an app already, remove that entry there, because this key is thrown away.",
    closeReplace:
      "Nothing was changed yet: the app you used so far keeps working. If you added the new key to an app already, remove that entry there, because this key is thrown away.",
    stay: "Back to the key",
    close: "Close anyway",
    notKnown:
      "The server gave no answer. It is not known whether the app was turned on. Type the code the app shows now to try again.",
  },
  proof: {
    lead: "Before this is changed, the server checks that it is you.",
    password: {
      label: "Password",
      needed:
        "The server asks for your password again, because it was last given more than 5 minutes ago.",
      empty: "Type your password.",
    },
    code: {
      label: "6-digit code from the app",
      help: "The code your authenticator app shows now.",
      empty: "Type the 6 digits the app shows.",
    },
    recovery: {
      label: "Recovery code",
      help: "One of the codes you saved. It is used up. Capital letters, spaces and dashes do not matter.",
      empty: "Type one of your recovery codes.",
    },
    useRecovery: "Use a recovery code instead",
    useApp: "Use the code from the app",
    act: "Continue",
  },
  off: {
    title: "Turn the authenticator app off",
    lead: "After this, signing in needs the password alone. You can turn the app on again later.",
    act: "Turn it off",
    done: "The authenticator app is off. Signing in needs the password alone.",
    notKnown:
      "The server gave no answer. It is not known whether the app was turned off. Look under Settings, and do it again if it is still on.",
  },
  refused: {
    "wrong-code":
      "That code does not match, or it was used before. Nothing was changed. Type the code the app shows now.",
    "wrong-recovery":
      "That recovery code does not match, or it was used before. Nothing was changed. Check it, and try again.",
    "wrong-password": "That password does not match. Nothing was changed.",
    "rate-limited":
      "There were too many tries. Nothing was changed. Wait some minutes, then try again.",
    "server-busy": "The server is busy. Nothing was changed. Try again in a moment.",
    "no-such-route":
      "This server is older than this page and can't do that yet. Nothing was changed.",
  } as Readonly<Record<string, string>>,
  noAnswer: "The server gave no answer. Nothing was changed. Try again.",
  /** A code that would be right at another time. Both clocks are shown, so the wrong one is seen. */
  clock: (server: string, here: string): string =>
    `That code belongs to another time, so it was not taken. The clock of the server or of your phone may be wrong. The server's clock shows ${server}. This device shows ${here}. Set the wrong one right, then type the code the app shows.`,
  lost: {
    title: "Your authenticator app is still on",
    used: "You signed in with a recovery code in place of the app. That code is used up.",
    next: "The next sign-in asks for the app's code again. If you can't use the app any more, set it up again or turn it off now.",
    now: "For the next few minutes the server asks nothing more for either.",
    setUp: "Set it up again",
    off: "Turn it off",
    later: "Keep it as it is",
    laterNote: "Without the app, each sign-in uses up one more recovery code.",
    kept: "The authenticator app stays on.",
    back: "Back",
  },
  first: {
    title: "Add an authenticator app",
    optional: "This step is optional. You can do it later under Settings.",
    act: "Set it up",
    skip: "Skip for now",
  },
} as const;

/** Passkeys: adding one, the list, and what to say where they can't work. */
export const PASSKEYS = {
  name: "Passkeys",
  about:
    "A passkey signs you in with your fingerprint, your face or the screen lock of your device, without the password. The password keeps working.",
  address: (address: string): string =>
    `A passkey belongs to this address, ${address}. If the server's address changes, the passkeys stop working, and you sign in with your password.`,
  none: "No passkey was added yet.",
  count: (n: number): string => plural(n, "{n} added", "{n} added"),
  unavailable: {
    plain:
      "Passkeys work only at an address that starts with https, or at localhost on the server's own machine.",
    browser: "This browser can't use passkeys.",
    elsewhere: (address: string): string =>
      `Passkeys work only at ${address}, and this page was opened at another address.`,
    noAddress:
      "Passkeys need the server's address: write it into ITSYNCS_PUBLIC_URL in the server's settings, and start the server again.",
    signIn: "Passkeys do not work at the address this page was opened at.",
  },
  row: {
    added: (when: string): string => `Added ${when}.`,
    used: (when: string): string => `Last used ${when}.`,
    unused: "Not used yet.",
    synced: "Kept in your password manager and available on your other devices.",
    device: "Only on the device it was made on.",
    key: "On a security key.",
    elsewhere: (address: string): string =>
      `It belongs to another address, ${address}, and does not work at this one.`,
    rename: "Rename…",
    remove: "Remove…",
  },
  add: {
    button: "Add a passkey…",
    title: "Add a passkey",
    loading: "The server is getting ready for a new passkey.",
    lead: "Your browser asks where to keep the passkey: on this device, in your password manager, or on a security key. Then it asks for your fingerprint, face, PIN or screen lock.",
    nameLabel: "Name of the passkey",
    nameHelp:
      "A name you will know it by, such as the device or the password manager that keeps it.",
    nameEmpty: "Type a name for the passkey.",
    nameLong: "Use a name of 60 characters or fewer.",
    fallbackName: "My passkey",
    act: "Add the passkey",
    waiting: "Your browser is asking you now.",
    cancelled:
      "Nothing was chosen, so no passkey was added. Nothing was changed. You can try again.",
    exists:
      "This device or password manager has a passkey for this server already, so no second one was made. Nothing was changed.",
    address: "This browser takes no passkey at this address. Nothing was changed.",
    failed:
      "The browser could not make a passkey. Nothing was changed. Try again, or keep it somewhere else.",
    expired:
      "That took longer than 5 minutes, so the server no longer takes it. Nothing was changed. Start again.",
    again: "Start again",
    full: (most: number): string =>
      `There are ${most} passkeys, and that is the most. Remove one first.`,
    notKnown:
      "The server gave no answer. It is not known whether the passkey was added. Look at the list under Settings, and add it again if it is not there.",
    done: "The passkey is added. From the next sign-in on, choose Sign in with a passkey.",
    doneKeep: "Your password keeps working, and so do your recovery codes.",
    finish: "Done",
  },
  rename: {
    title: "Rename the passkey",
    act: "Save the name",
    done: (name: string): string => `The passkey is now called ${name}.`,
    notKnown: "The server gave no answer. It is not known whether the name was saved. Try again.",
  },
  remove: {
    title: "Remove the passkey",
    lead: (name: string): string =>
      `After this, the passkey "${name}" no longer signs in. Your password keeps working.`,
    last: "It is your last passkey. That is fine: signing in then needs your password.",
    device:
      "The server forgets it. To tidy up, delete it as well where it is kept: on the device, in the password manager, or on the security key.",
    act: "Remove the passkey",
    done: (name: string): string => `The passkey "${name}" was removed. It no longer signs in.`,
    notKnown:
      "The server gave no answer. It is not known whether the passkey was removed. Look at the list, and remove it again if it is still there.",
  },
  password: {
    about: "Forgot the password? A passkey can set a new one.",
    button: "Set a new password with a passkey…",
    title: "Set a new password with a passkey",
    lead: "For when you forgot the password. Your passkey stands in for it: your browser asks for the passkey, and then the new password is set.",
    leadProved:
      "For when you forgot the password. You showed a passkey a moment ago, so nothing more is asked.",
    safe: "Every other browser must sign in again. Recovery codes, passkeys and the authenticator app stay as they are. Devices do not need the password.",
    act: "Set the new password",
    cancelled: "Nothing was chosen, so the password was not changed. Try again.",
    wrong:
      "The server did not take that passkey, so the password was not changed. Use a passkey from the list under Settings.",
    failed: "The browser could not use a passkey, so the password was not changed. Try again.",
  },
  first: {
    title: "Add a passkey",
    optional: "This step is optional. You can do it later under Settings.",
    act: "Add a passkey",
    skip: "Skip for now",
    later: "You can add one later under Settings, at an address where passkeys work.",
    next: "Continue",
  },
  refused: {
    "wrong-passkey": "The server did not take that passkey. Nothing was changed. Try again.",
    "passkey-expired":
      "That took longer than 5 minutes, so the server no longer takes it. Nothing was changed. Try again.",
    "passkey-exists": "This passkey was added before. Nothing was changed.",
    "no-passkeys-here": "The server takes no passkeys at this address. Nothing was changed.",
    "bad-passkey-name":
      "The server did not take that name. Nothing was changed. Use up to 60 letters and digits.",
    "unknown-passkey": "That passkey is no longer there. Nothing was changed.",
    "password-short": "Use at least 12 characters for the new password.",
    "password-long":
      "That password is too long for the server. Use a shorter one, of 250 characters or fewer.",
    "rate-limited":
      "There were too many tries. Nothing was changed. Wait some minutes, then try again.",
    "server-busy": "The server is busy. Nothing was changed. Try again in a moment.",
    starting: "The server is still starting. Nothing was changed. Try again in a moment.",
    "no-such-route":
      "This server is older than this page and can't do that yet. Nothing was changed.",
  } as Readonly<Record<string, string>>,
  noAnswer: "The server gave no answer. Nothing was changed. Try again.",
} as const;

export const CONTENT = {
  empty: "This version is empty.",
  same: "The two are the same.",
  notKept: "The content of this version is no longer kept. Choose another version.",
  binary: (type: string | null, size: string): string =>
    `This file is not text, so it is not shown here. It is a file${type === null ? "" : ` of type ${type}`}, ${size}. To look at it, restore this version and open it in Obsidian.`,
  tooLarge: (size: string): string =>
    `It is ${size}, too large to show here. To look at it, restore this version and open it in Obsidian.`,
  cut: (lines: number): string => `Only the first ${lines} lines are shown.`,
  only: { from: "Only in this version: ", to: "Only in the current version: " },
  lead: "A minus marks a line of this version. A plus marks a line of the current version.",
} as const;

export const NOT_KNOWN = "Not known";
/** For a server that is older than this page. The page of a current server never says it. */
export const OLDER_SERVER =
  "This server is older than the admin page and does not do this. Update the server.";
/** The one heading under which raw codes, file names and commands are shown. */
export const FOR_SUPPORT = "Details for support";

/** What is said while something loads. Each names what is loading. */
export const LOADING = {
  page: "Loading…",
  files: "Loading files…",
  versions: "Loading versions…",
  version: "Loading this version…",
  current: "Loading the current version…",
  texts: "Loading both versions…",
  deleted: "Loading deleted files…",
  storage: "Loading storage…",
  more: "Loading…",
  code: "Making a code…",
} as const;

/** A server that is older than this page, and an address that names nothing. */
export const NOT_HERE = {
  history:
    "This server does not show its history on the admin page. Nothing was changed. Every recorded version is still on the server.",
  deleted:
    "This server does not list its deleted files on the admin page. They are still kept. Update the server to see them here.",
  storage:
    "This server does not report how much space its vaults take. Update the server to see it here.",
  device: "This device is not in the list. It may have been removed.",
  vault: "This server has no vault with that name.",
  conflict:
    "This conflict is no longer in the list. One of its two files was deleted, or it was settled already.",
  file: "This file is not on the server. The address may be wrong, or it is from another server.",
  noVault: "There is no vault, so there are no deleted files.",
} as const;

export const DEVICE_STATE_NOT_TOLD = {
  badge: "Not known",
  line: "This server does not report where its devices stand. Open Obsidian on the device to see its sync status.",
  lead: "This server does not report where its devices stand. Open Obsidian on a device to see its sync status.",
} as const;

export const CONFLICT = {
  lead: "A file that was changed in two places, where the changes could not be combined. Both versions are kept: the file, and a conflict copy beside it.",
  empty:
    "No conflicts. When a file is changed in two places and the changes can't be combined, both versions show up here.",
  notListed:
    "This server does not list conflicts on the admin page. A conflict copy is a file in the vault, beside the file it belongs to.",
  same: "The two versions are the same now.",
  only: { from: "Only in the file: ", to: "Only in the conflict copy: " },
  binary: "These files can't be compared line by line. Open each one in Obsidian to look.",
  other:
    "The version you do not keep stays in the history, and the conflict copy goes to Deleted files. Both can be restored.",
  safe: "Until you choose, both stay as they are. To keep both, there is nothing to do.",
  byHand:
    "This server can't settle a conflict from the admin page. In Obsidian, delete the one you do not want.",
  both: "To keep both, do nothing: both files stay in the vault. This list shows them until one is kept.",
  keepFile: "Keep the file",
  keepCopy: "Keep the conflict copy",
  title: (which: "file" | "copy", name: string): string =>
    which === "file"
      ? `Keep "${name}" and delete its conflict copy?`
      : `Replace "${name}" with its conflict copy?`,
  body: (which: "file" | "copy", device: string): readonly string[] =>
    which === "file"
      ? [
          `The file stays as it is. The conflict copy from ${device} is deleted on every device.`,
          "The conflict copy goes to Deleted files, and can be restored from there.",
        ]
      : [
          `The content of the conflict copy from ${device} becomes the newest version of the file. Then the conflict copy is deleted on every device.`,
          "What the file holds now stays in its history, and can be restored from there.",
        ],
  act: (which: "file" | "copy"): string =>
    which === "file" ? "Keep the file" : "Use the conflict copy",
  working: "Keeping…",
  done: {
    kept: "Done. The conflict is settled.",
    "delete-waits":
      "The delete of the conflict copy waits under Decisions, because many files were deleted today.",
    "copy-not-deleted":
      "The file now has the content of the conflict copy. The copy itself could not be deleted. Look at the conflict again.",
  },
  refused: {
    "not-committed": {
      what: "One of the two files changed after you looked.",
      safe: "Nothing was changed.",
      todo: "Look at both versions again, then choose.",
    },
    "too-large": {
      what: "The conflict copy is too large to be made the file from the admin page.",
      safe: "Nothing was changed.",
      todo: "In Obsidian, delete the file you do not want and rename the conflict copy.",
    },
  } as Readonly<Record<string, StateText>>,
} as const;

export const DECIDE = {
  waiting: "Nothing has been deleted. Nothing is decided by waiting, and there is no time limit.",
  none: "Nothing here is decided by waiting. There is no time limit.",
  later: "Nothing was changed. It stays under Decisions.",
  requests: (n: number): string =>
    plural(
      n,
      "{n} request to delete is waiting for you.",
      "{n} requests to delete are waiting for you.",
    ),
  requestFiles: (n: number): string =>
    plural(n, "{n} file. It has not been deleted.", "{n} files. None has been deleted."),
  diskFiles: (n: number): string =>
    plural(n, "{n} file. It is not synced yet.", "{n} files. They are not synced yet."),
  disk: "Changes in the server folder are waiting for you.",
} as const;

export const UNDO = {
  removing: (name: string): string => `${name} is removed in 10 seconds.`,
  deleting: (n: number): string =>
    plural(n, "{n} file is deleted in 10 seconds.", "{n} files are deleted in 10 seconds."),
  notSent: "Nothing has been sent yet. Keep this page open.",
  undone: "Undone. Nothing was sent.",
} as const;

export const DONE = {
  removed: (name: string): string => `${name} is removed. Its files stay on it.`,
  renamed: (name: string): string => `The device is now called ${name}.`,
  dismissed: (n: number): string => plural(n, "Alert dismissed.", "{n} alerts dismissed."),
  restored: (n: number): string => plural(n, "{n} file is kept.", "{n} files are kept."),
  deleted: (n: number): string => plural(n, "{n} file deleted.", "{n} files deleted."),
  disk: (n: number): string =>
    plural(
      n,
      "{n} file now has its version from the server folder.",
      "{n} files now have their version from the server folder.",
    ),
  missing: "The file is back in the server folder.",
  version: "The earlier version is now the newest one. Nothing was removed.",
  backup: "The backup is made.",
  export: "The export is made.",
  copied: "Copied.",
  confirmed: "Confirmed.",
  vaultRestore: "The vault is being restored. An undo point was made first.",
  undoRestore: "The restore is being undone.",
  undoPoint: "The undo point was removed. No file changed.",
  defaultSet: "This is now the colour set for everybody who has chosen none.",
  vaultCreated: (name: string): string => `Vault "${name}" is ready.`,
  vaultRenamed: (name: string): string => `The vault is now called ${name}.`,
  addressSaved: "The address for devices was saved.",
} as const;

/** Some were done and some were not. Never rounded up. */
export function partly(done: number, total: number): string {
  return `${done} of ${total} were done. The others were not. Look at the list again.`;
}

export const VAULT_RESTORE = {
  title: (name: string, when: string): string =>
    `Restore vault "${name}" to how it was on ${when}?`,
  lead: "Every file returns to its content and place at that time. Files created later stay. Nothing is deleted. An undo point is made first, so you can undo it.",
  point: "Until you remove this undo point, the server keeps what it needs to undo the restore.",
  undoTitle: "Undo this restore?",
  undoBody: [
    "Files go back to how they were just before it. A file changed since then keeps its newer version, and the older one becomes a conflict copy.",
    "Nothing is deleted.",
  ],
  removeTitle: "Remove this undo point?",
  removeBody: ["No file changes. After this, that restore can no longer be undone."],
} as const;

export const PAIR = {
  again: (name: string): string =>
    `Connect ${name} again with a new code. Its files and unsent changes stay on it. It then compares every file with the server, and that check deletes nothing.`,
  tooMany: "There are too many open codes. Wait until one has expired. Nothing was connected.",
  noAnswer:
    "The server gave no answer, so no code was made. Nothing was connected. Check the connection, then try again.",
  notMade: "The server made no code. Nothing was connected. Try again.",
  watch: "When the device is connected, it shows up under Devices.",
  lost: "This page could not ask the server whether the device has connected. The code still works until it expires.",
  tryAgain: "Try again",
  address: "Server address",
  code: "Code",
  copyAddress: "Copy address",
  copyCode: "Copy code",
  addressCopied: "The server address is copied.",
  codeCopied: "The code is copied.",
} as const;

export const FIRST = {
  steps: [
    "Setup code",
    "Secure address",
    "Password",
    "Recovery codes",
    "Authenticator app",
    "Passkey",
    "First vault",
    "First device",
  ],
  https: {
    title: "How is the server reached?",
    lead: "Devices and browsers need an address that starts with https. Until then the page asks for no password.",
    plain: "This page was opened without a secure connection, so it asks for no password here.",
    paths: [
      {
        id: "tailscale",
        name: "Tailscale",
        tag: "Recommended at home",
        about: "No port is open to the internet. Each device needs the Tailscale app.",
      },
      {
        id: "domain",
        name: "Your own domain",
        tag: null,
        about: "Caddy gets a certificate by itself. A DNS challenge needs no open port.",
      },
      {
        id: "cloudflare",
        name: "Cloudflare Tunnel",
        tag: null,
        about: "No port is open. Cloudflare can read the traffic it carries.",
      },
      {
        id: "proxy",
        name: "My own proxy",
        tag: "Advanced",
        about: "The server must be told which proxy it can trust.",
      },
    ],
    reached: "The server was reached over a secure connection.",
    notReached: "The server was not reached.",
  },
  password: {
    title: "Choose a password for the admin",
    lead: "Whoever has it can read every note on this server.",
    short: "Use at least 12 characters.",
    different: "The two are not the same.",
  },
  vault: {
    title: "Name the first vault",
    lead: "A vault is one set of notes. You can add more later.",
    empty: "Type a name.",
  },
  device: {
    title: "Connect the first device",
    lead: "The first sync deletes nothing, on the device and on the server.",
  },
  ready: "Your server is ready.",
} as const;

export const SIGN_IN = {
  title: "Sign in",
  refused: {
    "wrong-password": "That password does not match. Nothing was changed.",
    malformed: "That password does not match. Nothing was changed.",
    "rate-limited":
      "There were too many tries. Nothing was changed. Wait some minutes, then try again.",
    "https-required":
      "This page was opened without a secure connection, so the server takes no password here. Open it at the address that starts with https.",
    "server-busy": "The server is busy. Nothing was changed. Try again in a moment.",
    starting: "The server is still starting. Nothing was changed. Try again in a moment.",
  } as Readonly<Record<string, string>>,
  noAnswer: "The server gave no answer. Nothing was changed. Try again.",
  notOffered: "This server has no sign-in for this page yet. Nothing was changed.",
  empty: "Type your password.",
  forgot: "Forgot password?",
  back: "Back to sign in",
  /** A passkey in place of the password. */
  passkey: {
    button: "Sign in with a passkey",
    or: "or",
    waiting: "Your browser is asking for your passkey.",
    cancelled:
      "Nothing was chosen, so nobody was signed in. Choose a passkey, or use your password.",
    wrong:
      "That passkey does not sign in here. It may have been removed, or belong to another server. Nothing was changed. Use your password.",
    expired:
      "That took longer than 5 minutes, so it was not taken. Nothing was changed. Try again.",
    address:
      "This browser offers no passkey at this address. Nothing was changed. Use your password.",
    failed:
      "The browser could not use a passkey. Nothing was changed. Try again, or use your password.",
  },
  /** The second step, where the authenticator app is on. */
  code: {
    title: "Type the code from your app",
    lead: "Your password is right. Now open your authenticator app, and type the 6-digit code it shows for this server.",
    label: "6-digit code",
    help: "It changes every 30 seconds. A space in it does not matter.",
    empty: "Type the 6 digits the app shows.",
    wrong:
      "That code does not match, or it was used before. Nothing was changed. Type the code the app shows now.",
    cant: "I can't use my authenticator app",
    passwordChanged: "The password was changed in the meantime. Type the new one.",
  },
  /** In place of the app: a recovery code. */
  lost: {
    title: "Sign in with a recovery code",
    lead: "Type one of your recovery codes in place of the code from the app. The recovery code is used up. Once you are in, you can set the app up again or turn it off.",
    label: "Recovery code",
    help: "One of the 10 codes you saved. Capital letters, spaces and dashes do not matter.",
    empty: "Type one of your recovery codes.",
    wrong:
      "That recovery code does not match, or it was used before. Nothing was changed. Check it, and try again.",
    toApp: "Back to the code from the app",
    none: "I have no recovery code either",
  },
} as const;

/** A forgotten password, and a server whose owner lost every way in. */
export const FORGOT = {
  title: "Choose a new password",
  lead: "Type one of your recovery codes and a new password. The code is used up, and every browser is signed out.",
  safe: "Devices sync on the whole time. No note is touched.",
  code: {
    label: "Recovery code",
    help: "One of the 10 codes you saved. Capital letters, spaces and dashes do not matter.",
    empty: "Type one of your recovery codes.",
  },
  act: "Set the new password",
  /** Where the authenticator app is on, its code is needed besides the recovery code. */
  app: {
    needed:
      "The authenticator app is on for this server, so its code is needed too. Type the 6-digit code the app shows now.",
    label: "6-digit code from your authenticator app",
    help: "A recovery code stands in for the password or for the app, not for both.",
    empty: "Type the 6 digits the app shows.",
    wrong:
      "The recovery code or the 6-digit code does not match, or one of them was used before. Nothing was changed. Check both, and try again.",
    neither: "I can't use my authenticator app either",
  },
  toServer: "I have a code from the server",
  noCodes: "No recovery code at hand?",
  server: {
    title: "Use a code from the server",
    lead: "For when the password and the recovery codes are both lost. Run this command on the machine the server runs on. It prints a code that works once, for 15 minutes.",
    /** For a server that does not say how it was started. A current server names its own command. */
    command: "docker exec itsyncs reset-code",
    other: "Without Docker, run itsyncs reset-code where the server runs.",
    label: "Code from the server",
    help: "Capital letters, spaces and dashes do not matter.",
    empty: "Type the code the command printed.",
    next: "After this, every browser is signed out, and the page shows you new recovery codes. The old ones stop working. An authenticator app that was on is turned off, and every passkey is removed.",
    toCodes: "I have a recovery code",
  },
  refused: {
    "wrong-code":
      "That code does not match, or it was used before. Nothing was changed. Check it, and try again.",
    "no-code":
      "No code from the server is in force. A code works once, for 15 minutes, and a restart of the server ends it. Run the command again, and type the new code.",
    "rate-limited":
      "There were too many tries. Nothing was changed. Wait some minutes, then try again.",
    "password-short": "Use at least 12 characters for the new password.",
    "password-long":
      "That password is too long for the server. Use a shorter one, of 250 characters or fewer.",
    "https-required":
      "This page was opened without a secure connection, so the server takes no code here. Open it at the address that starts with https.",
    "server-busy": "The server is busy. Nothing was changed. Try again in a moment.",
    starting: "The server is still starting. Nothing was changed. Try again in a moment.",
    "first-start": "This server has no admin yet. Load the page again to set it up.",
    "no-such-route":
      "This server is older than this page and can't do that yet. Nothing was changed.",
  } as Readonly<Record<string, string>>,
  noAnswer:
    "The server gave no answer. It is not known whether the password was changed. Try to sign in with the new password. If that fails, do this again.",
} as const;

export const BACKUP = {
  none: "No backup has been made from this page.",
  noneTodo: "Make one before you rely on this server for your only copy.",
  byHand:
    "The admin page can't make a backup on this server. You make one with a command, on the machine the server runs on.",
  byHandWhy:
    "The server keeps running while the backup is made, and no device is interrupted. You do not stop the server.",
  why: "A backup takes the history, the content and the vault folders together. A copy of the vault folders alone has no history.",
  steps: [
    "Run the backup command on the machine the server runs on. It is under Details for support.",
    "The command says where it wrote the backup. The backup is one file.",
    "Copy that file to another computer. It holds your notes and the server's secret, so keep it private.",
    "Make a backup every night. The backup guide has a script for that, which also checks each backup.",
  ],
  /**
   * The command of the server's own backup, as it fits how the server runs, and where its file is.
   * Shown only under "Details for support". A server that names no command is taken as one in Docker.
   */
  details: (
    said: {
      readonly command: string;
      readonly runsIn: "docker" | "try" | "direct";
      readonly withData: boolean;
    } | null,
  ): readonly string[] => {
    const { command, runsIn, withData } = said ?? {
      command: "docker exec itsyncs itsyncs backup",
      runsIn: "docker" as const,
      withData: false,
    };
    if (runsIn === "docker") {
      return [
        command,
        COMMAND_HELP.docker,
        "The backup is written inside the container, below /data/backups, and the command names the file. Copy it out with: docker cp itsyncs:/data/backups/<name of the file> .",
        "The guide docs/BACKUP-AND-UPDATES.md, part 1, has a script that does both and checks the backup: sh nightly-backup.sh ~/itsyncs-backups",
      ];
    }
    return [
      command,
      runsIn === "direct"
        ? COMMAND_HELP.direct
        : withData
          ? COMMAND_HELP.tryData
          : COMMAND_HELP.try,
      "The backup is written into the folder backups of the data folder, and the command names the file. For another place, add --to and a folder.",
      "The guide: docs/BACKUP-AND-UPDATES.md, part 8.",
    ];
  },
  working: "Making a backup…",
} as const;

export const EXPORT = {
  act: "Export every file and version",
  working: "Exporting…",
  byHand:
    "The admin page can't export a vault on this server. The files of a vault are plain files in the server folder, which you can copy at any time.",
  note: "Earlier versions are not in that folder. Restore the ones you need here first.",
  /** Where the files are, by name. Shown only under "Details for support". */
  details: (vault: string): readonly string[] => [
    `In the data folder: vaults/${vault}`,
    `docker cp -a itsyncs:/data/vaults/${vault} ./${vault}`,
  ],
} as const;

export const NEW_VAULT = {
  title: "Add a vault",
  how: "How to add a vault",
  none: "No vaults. A vault is one set of notes. Add one on the server, then connect a device to it.",
  noneCreate: "No vaults. A vault is one set of notes. Add a vault, then connect a device to it.",
  lead: "A vault is one set of notes. It is added on the server, in these steps.",
  byHand:
    "The admin page can't add a vault. A vault is named in the server's settings, and the server opens it when it starts.",
  steps: [
    "Open the settings the server is started with.",
    "Add the name to the list of vaults, after a comma. Use small letters, digits and hyphens.",
    "Start the server again, the way you started it the first time.",
    "The new vault then shows up here. Connect a device to it.",
  ],
  create: {
    lead: "A vault is one set of notes. Give it a name you will know it by on your devices.",
    label: "Name of the vault",
    help: "Letters, digits and spaces all work. You can rename it later.",
    empty: "Type a name for the vault.",
    act: "Create the vault",
    exists:
      "Another vault on this server already has that name. Nothing was changed. Choose another name.",
    badName: "Use a name of 60 characters or fewer. Nothing was changed.",
    noAnswer:
      "The server gave no answer. It is not known whether the vault was made. Look at the list, and try again if it is not there.",
  },
  rename: {
    button: "Rename…",
    title: "Rename the vault",
    lead: "Connected devices keep syncing without any change on them. Their notes and history stay as they are.",
    act: "Save the name",
    noAnswer: "The server gave no answer. It is not known whether the name was saved. Try again.",
  },
  /** The setting by its name. Shown only under "Details for support". */
  details: [
    "The list of vaults is the setting ITSYNCS_VAULTS, for example ITSYNCS_VAULTS=notes,work",
    "With the guide's Docker setup it is in the environment part of the compose file.",
  ],
} as const;

export const STORAGE = {
  title: "Storage",
  disk: "The server's disk",
  all: "All vaults together",
  everyVersion: "Every version is kept. Nothing is removed.",
  again: "Try again",
} as const;

export const SERVER_SETTINGS = {
  where: "These are set on the server, not on the admin page.",
  whereSome: "History and delete limits are set where the server is started.",
  notSet: "Not set",
  https: { yes: "Yes", local: "No. This page was opened on the server itself." },
  address: {
    change: "Change…",
    title: "Address for devices",
    lead: "This is the address that new connect codes and QR codes carry. It starts with https.",
    label: "Address of the server",
    help: "For example https://notes.tail1234.ts.net or https://notes.example.com.",
    useHere: "Use this page's address",
    test: "Test this address",
    save: "Save the address",
    clear: "Clear the saved address",
    empty: "Type the address of the server.",
    tailscale:
      "Tailscale gives your server an address that starts with https and a certificate that phones trust. No port is open to the internet.",
    domain:
      "With your own domain, a proxy such as Caddy gets a public certificate that phones and computers trust.",
    phones:
      "Phones refuse raw number addresses and home certificates unless the root certificate was installed and trusted on the phone.",
    impact:
      "Connected devices keep all their files. Connect each device again in its plugin settings so it uses the new address. Passkeys belong to the earlier address, and your password keeps working.",
    refused: {
      "bad-server-address":
        "That is not a valid address. Nothing was changed. Type an address that starts with https.",
      "https-required":
        "Devices need an address that starts with https. Nothing was changed. Use an https address.",
    } as Readonly<Record<string, string>>,
    noAnswer:
      "The server gave no answer. It is not known whether the address was saved. Look under Settings, and try again if needed.",
  },
} as const;

/** One line under a command, for the way the server was started. */
export const COMMAND_HELP = {
  docker: "If your container has another name than itsyncs, use that name.",
  try: "Run it in the folder of ItSyncs, in a second window.",
  tryData:
    "Run it in the folder of ItSyncs, in a second window. You started the server with --data, so add the same --data here.",
  direct:
    "Here itsyncs is the server's own command: node packages/server-app/dist/src/cli.js, with the same settings as the server.",
} as const;

export interface UpdateStep {
  readonly text: string;
  /** Each is one line to run, with a button that copies it. */
  readonly commands: readonly string[];
}

const PLUGIN_STEP: UpdateStep = {
  text: 'Then update the plugin on each device, the way you installed it. With BRAT, run its command "Check for updates to all beta plugins and UPDATE". The Devices page shows the plugin version of each device.',
  commands: [],
};

/** A newer version of ItSyncs: the notice, the Settings, and the steps of an update (spec 011). */
export const UPDATES = {
  title: "New versions",
  available: (latest: string, current: string): string =>
    `ItSyncs ${latest} is available. You have ${current}.`,
  upToDate: (current: string): string => `ItSyncs is up to date. You have ${current}.`,
  have: (current: string): string => `You have ItSyncs ${current}.`,
  off: "Update check is off.",
  notYet: "Not checked yet.",
  lastChecked: "Last checked:",
  notReached: "Could not reach GitHub.",
  notReachedHelp: "This is normal for a server without internet access. Sync is not affected.",
  whatIsNew: "What is new",
  newTab: "opens GitHub in a new tab",
  how: "How to update",
  hide: "Hide this notice until the next version",
  hidden: "Hidden until the next version. Settings still shows it.",
  checkNow: "Check now",
  checking: "Asking GitHub…",
  tooSoon: "It was checked a moment ago. Try again in a minute.",
  noAnswer: "The server gave no answer. Nothing was changed. Try again.",
  switch: "Check for new versions",
  switchHelp: "Once a day, the server asks GitHub for the newest version number.",
  turnedOn: "Update check is on.",
  turnedOff: "Update check is off. The server asks GitHub nothing.",
  offBySetting:
    "It was turned off where the server is started, so this page can't turn it on. The server asks GitHub nothing.",
  /** The setting, by its name. Shown only under "Details for support". */
  details: [
    "The setting ITSYNCS_UPDATE_CHECK=no is given where the server is started. Remove it, or set it to yes, and start the server again.",
  ],
  about:
    "To check, the server asks GitHub for the newest release of ItSyncs: once a day at most, and when you press Check now. It sends nothing about this server, your devices or your notes. Like every request on the internet, it shows GitHub the internet address of the server. The server asks no other site, and it sends no usage data. ItSyncs does not update by itself: it only tells you.",
  firstStart:
    "Once a day this server asks GitHub whether a newer ItSyncs exists. It sends nothing about you or your notes. You can turn this off under Settings.",
  /** After the plugin's version of a device that is older than the server. */
  olderPlugin: (server: string): string => `older than this server (${server})`,
  olderPluginHelp: (server: string): string =>
    `This device has an older plugin than this server, which has ${server}. Update the plugin on it.`,
  steps: {
    lead: "ItSyncs does not update by itself. Do these steps on the computer the server runs on.",
    // With Docker there are two ways, and the page cannot see which one a server uses: it shows
    // both, the usual one first. docs/BACKUP-AND-UPDATES.md says the same with the same words.
    docker: [
      {
        text: "Make a backup first.",
        commands: ["mkdir -p ~/itsyncs-backups", "sh nightly-backup.sh ~/itsyncs-backups"],
      },
      {
        text: "Get the new version and start it. Run both lines in the folder with your compose.yaml. If you wrote a version number into compose.yaml, write the new number there first.",
        commands: ["docker compose pull", "docker compose up -d"],
      },
    ],
    dockerSource: [
      {
        text: "Make a backup first.",
        commands: ["mkdir -p ~/itsyncs-backups", "sh docs/nightly-backup.sh ~/itsyncs-backups"],
      },
      {
        text: "Get the new source, build it and start it. Run both lines in the folder with the source.",
        commands: [
          "git pull",
          "docker compose -f compose.yaml -f compose.build.yaml up -d --build",
        ],
      },
    ],
    dockerFor: {
      image:
        "With the published image. This is for you if you installed ItSyncs with the file compose.yaml alone, as the install guide says: Docker downloads the server.",
      source:
        "From the source. This is for you if you build the server yourself, with the file compose.build.yaml.",
    },
    plugin: PLUGIN_STEP.text,
    try: [
      { text: "Stop the server: press Ctrl+C in its window.", commands: [] },
      {
        text: "Get the new version and build it. Run these lines in the folder of ItSyncs.",
        commands: ["git pull", "npm ci", "npm run try"],
      },
      { text: "Start the server again.", commands: ["node dist/try/server.mjs start"] },
      {
        text: "Then copy the three files of dist/plugin into each test vault again, as TRY-IT.md says.",
        commands: [],
      },
    ],
    direct: [
      {
        text: "Make a backup first. The guide below says how, in its part about a server without Docker.",
        commands: [],
      },
      { text: "Stop the server.", commands: [] },
      {
        text: "Get the new version and build it. Run these lines in the folder with the source.",
        commands: ["git pull", "npm ci", "npm run admin:build"],
      },
      { text: "Start the server again, the way you started it before.", commands: [] },
      PLUGIN_STEP,
    ],
    after:
      "Your notes, their history and your devices stay. Devices notice a short pause while the server starts again.",
    guide: "The guide: backup and updates",
    tryGuide: "The guide: Try it",
    copy: "Copy this line",
  } as {
    readonly lead: string;
    readonly docker: readonly UpdateStep[];
    readonly dockerSource: readonly UpdateStep[];
    readonly dockerFor: { readonly image: string; readonly source: string };
    readonly plugin: string;
    readonly try: readonly UpdateStep[];
    readonly direct: readonly UpdateStep[];
    readonly after: string;
    readonly guide: string;
    readonly tryGuide: string;
    readonly copy: string;
  },
} as const;

/** The fixed addresses at GitHub. A version is put in only after it was read as three numbers. */
export const UPDATE_LINKS = {
  release: (version: string): string =>
    `https://github.com/raiz-toff/ItSyncs/releases/tag/${version}`,
  guide:
    "https://github.com/raiz-toff/ItSyncs/blob/main/docs/BACKUP-AND-UPDATES.md#5-updating-the-server",
  tryGuide: "https://github.com/raiz-toff/ItSyncs/blob/main/TRY-IT.md",
} as const;

export const RECOVERY: readonly string[] = [
  "Leave the server running. While sync is paused it writes nothing.",
  "Copy the whole data folder to another disk, as it is.",
  "Put back the newest backup of the whole data folder, if there is one.",
  "With no backup, delete nothing. Your notes are plain files in the server folder: copy them to a safe place, then report the problem.",
  "Afterwards each device compares all its files with the server. That check deletes nothing.",
];

const did = (icon: IconName, words: string): { icon: IconName; words: string } => ({ icon, words });

/** Each is said after the name of the device or place the change came from. */
export const ACTIVITY = {
  notListed:
    "This server does not list its newest changes on the admin page. They are recorded on the server.",
  none: "No changes yet. A change shows up here when a device has sent it.",
  kinds: {
    create: did("file-plus", "created"),
    edit: did("pencil", "edited"),
    merge: did("git-merge", "auto-merged"),
    "conflict-copy": did("files", "made a conflict copy of"),
    move: did("arrow-right-left", "moved or renamed"),
    delete: did("trash-2", "deleted"),
    restore: did("undo-2", "restored"),
    "server-disk": did("hard-drive", "changed"),
  } satisfies Readonly<Record<ActivityKind, { icon: IconName; words: string }>>,
} as const;

export const APPEARANCE = {
  set: "Colours",
  mode: "Light or dark",
  density: "Space between lines",
  text: "Size of the text",
  motion: "Motion",
  keep: "Kept in this browser only. Other people keep their own choice.",
  serverDefault: "Use for everybody who has chosen none",
  isDefault: "Default of this server",
} as const;
