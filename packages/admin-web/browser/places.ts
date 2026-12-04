/** Where the checks look: every page, and what opens from it. */

export const PAGES = [
  "overview",
  "devices",
  "vaults",
  "decisions",
  "conflicts",
  "deleted",
  "history",
  "history/file-0",
  "alerts",
  "health",
  "settings",
] as const;

export type Step =
  | { readonly click: string; readonly words?: string }
  | { readonly press: string; readonly ctrl?: boolean }
  | { readonly type: string }
  | { readonly wait: number };

export interface Place {
  readonly name: string;
  readonly scene: string;
  readonly page: string;
  readonly steps: readonly Step[];
}

const click = (selector: string, words?: string): Step =>
  words === undefined ? { click: selector } : { click: selector, words };

export const OPENED: readonly Place[] = [
  {
    name: "recovery codes to save",
    scene: "save codes",
    page: "overview",
    steps: [click("button", "Show my recovery codes"), { wait: 200 }],
  },
  {
    name: "a forgotten password",
    scene: "signed out",
    page: "overview",
    steps: [click("button", "Forgot password?"), { wait: 100 }],
  },
  {
    name: "a code from the server",
    scene: "signed out",
    page: "overview",
    steps: [
      click("button", "Forgot password?"),
      click("button", "I have a code from the server"),
      { wait: 100 },
    ],
  },
  {
    name: "a code from the server, in a try",
    scene: "signed out, in a try",
    page: "overview",
    steps: [
      click("button", "Forgot password?"),
      click("button", "I have a code from the server"),
      { wait: 100 },
    ],
  },
  {
    name: "a code from the server, started directly",
    scene: "signed out, started directly",
    page: "overview",
    steps: [
      click("button", "Forgot password?"),
      click("button", "I have a code from the server"),
      { wait: 100 },
    ],
  },
  {
    name: "a code from the server, older server",
    scene: "signed out, older server",
    page: "overview",
    steps: [
      click("button", "Forgot password?"),
      click("button", "I have a code from the server"),
      { wait: 100 },
    ],
  },
  {
    // The last step of the first start, where the page says that the server checks for new versions.
    name: "the first start, its last step",
    scene: "first start, secure",
    page: "overview",
    steps: [
      click("input[name=code]"),
      { type: "abcdefgh12" },
      { press: "Enter" },
      click("button", "Test the connection"),
      { wait: 300 },
      click("button", "Continue"),
      click("input[name=password]"),
      { type: "a long enough one" },
      click("input[name=again]"),
      { type: "a long enough one" },
      { press: "Enter" },
      { wait: 300 },
      click("input[name=code]"),
      { type: "7KQ2-MXHD-93TB-WRPA-4NZC" },
      { press: "Enter" },
      click("button", "Skip for now"),
      click("button", "Continue"),
      click("input[name=name]"),
      { type: "Family" },
      { press: "Enter" },
      { wait: 300 },
    ],
  },
  {
    name: "device details, plugin older than the server",
    scene: "plugins older than the server",
    page: "devices/d5",
    steps: [],
  },
  {
    name: "how to update, with Docker",
    scene: "update available",
    page: "overview",
    steps: [click("main button", "How to update"), { wait: 300 }],
  },
  {
    name: "how to update, in a try",
    scene: "update, in a try",
    page: "overview",
    steps: [click("main button", "How to update"), { wait: 300 }],
  },
  {
    name: "how to update, started directly",
    scene: "update, started directly",
    page: "settings",
    steps: [click("main button", "How to update"), { wait: 300 }],
  },
  {
    name: "the update notice, hidden a moment ago",
    scene: "update available",
    page: "overview",
    steps: [click("main button[aria-label^='Hide this notice']"), { wait: 300 }],
  },
  {
    name: "checked for a new version",
    scene: "update available",
    page: "settings",
    steps: [click("main button", "Check now"), { wait: 300 }],
  },
  {
    name: "the update check turned off",
    scene: "update available",
    page: "settings",
    steps: [click("main [data-update-switch] [role=switch]"), { wait: 300 }],
  },
  {
    name: "new recovery codes",
    scene: "few codes",
    page: "settings",
    steps: [
      click("button", "Make new recovery codes"),
      click("[role=dialog] button", "Make new codes"),
      { wait: 200 },
    ],
  },
  {
    name: "the code of the authenticator app",
    scene: "signed out, authenticator on",
    page: "overview",
    steps: [
      click("input[name=password]"),
      { type: "the password" },
      { press: "Enter" },
      { wait: 200 },
    ],
  },
  {
    name: "a recovery code in place of the app",
    scene: "signed out, authenticator on",
    page: "overview",
    steps: [
      click("input[name=password]"),
      { type: "the password" },
      { press: "Enter" },
      click("button", "I can't use my authenticator app"),
      { wait: 100 },
    ],
  },
  {
    name: "the key for an authenticator app",
    scene: "authenticator lost",
    page: "overview",
    steps: [click("button", "Set it up again"), { wait: 200 }],
  },
  {
    name: "the authenticator app in Settings",
    scene: "fine",
    page: "settings",
    steps: [click("button", "Set up an authenticator app"), { wait: 200 }],
  },
  {
    name: "the authenticator app turned off after a sign-in without it",
    scene: "authenticator lost",
    page: "overview",
    steps: [click("button", "Turn it off"), { wait: 200 }],
  },
  {
    name: "turn the authenticator app off",
    scene: "authenticator on",
    page: "settings",
    steps: [click("button", "Turn it off"), { wait: 200 }],
  },
  {
    name: "change the password",
    scene: "needs",
    page: "settings",
    steps: [click("button", "Change the password")],
  },
  {
    name: "text of a version",
    scene: "needs",
    page: "history/file-0",
    steps: [click("ol button"), { wait: 200 }],
  },
  {
    name: "two versions compared",
    scene: "needs",
    page: "history/file-0",
    steps: [
      click("ol li:nth-child(2) button"),
      { wait: 200 },
      click("[role=dialog] [role=radio]", "Compare"),
      { wait: 200 },
    ],
  },
  { name: "device details", scene: "needs", page: "devices/d5", steps: [] },
  {
    name: "device menu",
    scene: "needs",
    page: "devices",
    steps: [click("button[data-row-action]")],
  },
  {
    name: "remove a device",
    scene: "needs",
    page: "devices",
    steps: [click("button[data-row-action]"), click("[role=menuitem]", "Remove")],
  },
  {
    name: "remove a device, waiting",
    scene: "needs",
    page: "devices",
    steps: [
      click("button[data-row-action]"),
      click("[role=menuitem]", "Remove"),
      click("[role=alertdialog] button", "Remove device"),
      { wait: 300 },
    ],
  },
  {
    name: "rename a device",
    scene: "needs",
    page: "devices",
    steps: [click("button[data-row-action]"), click("[role=menuitem]", "Rename")],
  },
  {
    name: "connect again",
    scene: "needs",
    page: "devices",
    steps: [click("button[data-row-action]"), click("[role=menuitem]", "Connect again")],
  },
  {
    name: "add a device",
    scene: "fine",
    page: "devices",
    steps: [click("main button", "Add a device")],
  },
  {
    name: "add a device, code",
    scene: "fine",
    page: "devices",
    steps: [
      click("main button", "Add a device"),
      click("[role=dialog] button", "Show code"),
      { wait: 400 },
    ],
  },
  { name: "vault", scene: "needs", page: "vaults/vault-1", steps: [] },
  {
    name: "how to add a vault",
    scene: "fine",
    page: "vaults",
    steps: [click("main button", "How to add a vault")],
  },
  {
    name: "how to add a vault, details",
    scene: "fine",
    page: "vaults",
    steps: [click("main button", "How to add a vault"), click("[role=dialog] summary")],
  },
  { name: "vault that is not there", scene: "fine", page: "vaults/nothing", steps: [] },
  { name: "device that is not there", scene: "fine", page: "devices/nothing", steps: [] },
  { name: "conflict that is not there", scene: "fine", page: "conflicts/nothing", steps: [] },
  { name: "storage, disk low", scene: "disk low", page: "vaults", steps: [] },
  { name: "storage, disk full", scene: "disk full", page: "vaults", steps: [] },
  { name: "overview, disk full", scene: "disk full", page: "overview", steps: [] },
  { name: "health, disk low", scene: "disk low", page: "health", steps: [] },
  { name: "health, backup by hand", scene: "fine", page: "health", steps: [click("main summary")] },
  { name: "health, with backup", scene: "with backup", page: "health", steps: [] },
  { name: "health, backup, none made", scene: "backup, none made", page: "health", steps: [] },
  { name: "vault, with export", scene: "with backup", page: "vaults/vault-1", steps: [] },
  {
    name: "vault, where the files are",
    scene: "fine",
    page: "vaults/vault-1",
    steps: [click("[role=dialog] summary")],
  },
  { name: "deleted files, none", scene: "one", page: "deleted", steps: [] },
  { name: "deleted files, long names", scene: "long", page: "deleted", steps: [] },
  {
    name: "deleted files, of another vault",
    scene: "thousand",
    page: "deleted/vault-2",
    steps: [],
  },
  { name: "deleted files, no such vault", scene: "fine", page: "deleted/nothing", steps: [] },
  {
    name: "deleted files, some selected",
    scene: "fine",
    page: "deleted",
    steps: [click("main [data-row] [role=checkbox]"), { wait: 100 }],
  },
  {
    name: "deleted files, nothing found",
    scene: "fine",
    page: "deleted",
    steps: [click("main input[type=search]"), { type: "zzz" }, { wait: 300 }],
  },
  {
    name: "deleted files, restored",
    scene: "fine",
    page: "deleted",
    steps: [click("main [role=checkbox]"), click("main button", "Restore 7 files"), { wait: 400 }],
  },

  {
    name: "restore a vault",
    scene: "fine",
    page: "vaults/vault-1",
    steps: [click("[role=dialog] button", "Restore to")],
  },
  {
    name: "remove an undo point",
    scene: "needs",
    page: "vaults",
    steps: [click("main button", "Remove undo point")],
  },
  {
    name: "deletes",
    scene: "needs",
    page: "decisions",
    steps: [click("main button", "Look at files")],
  },
  {
    name: "deletes, some chosen",
    scene: "needs",
    page: "decisions",
    steps: [click("main button", "Look at files"), click("[role=dialog] li [role=checkbox]")],
  },
  {
    name: "delete, second step",
    scene: "needs",
    page: "decisions",
    steps: [click("main button", "Look at files"), click("[data-removes]")],
  },
  {
    name: "use all disk versions",
    scene: "needs",
    page: "decisions",
    steps: [click("main button", "Use 24")],
  },
  {
    name: "all findings",
    scene: "needs",
    page: "decisions",
    steps: [click("main button", "Show all 24")],
  },
  {
    name: "one finding",
    scene: "needs",
    page: "decisions",
    steps: [click("main button[data-row]", "notes/recipes")],
  },
  { name: "conflict", scene: "needs", page: "conflicts/conflict-1", steps: [] },
  { name: "conflict, not text", scene: "needs", page: "conflicts/conflict-2", steps: [] },
  { name: "conflict, the same", scene: "needs", page: "conflicts/conflict-3", steps: [] },
  {
    name: "keep the file",
    scene: "needs",
    page: "conflicts/conflict-1",
    steps: [click("main button", "Keep the file")],
  },
  {
    name: "keep the conflict copy",
    scene: "needs",
    page: "conflicts/conflict-1",
    steps: [click("main button", "Keep the conflict copy")],
  },
  { name: "conflict, long names", scene: "long", page: "conflicts/conflict-1", steps: [] },
  {
    name: "restore a version",
    scene: "fine",
    page: "history/file-0",
    steps: [click("main button", "Restore")],
  },
  { name: "alert", scene: "needs", page: "alerts", steps: [click("main button[data-row]")] },
  {
    name: "alerts of one kind",
    scene: "needs",
    page: "alerts",
    steps: [click("main button[data-row]", "The vault")],
  },
  { name: "find", scene: "needs", page: "overview", steps: [{ press: "k", ctrl: true }] },
  {
    name: "find, nothing",
    scene: "fine",
    page: "overview",
    steps: [{ press: "k", ctrl: true }, { type: "zzz" }],
  },
  { name: "shortcuts", scene: "fine", page: "overview", steps: [{ press: "?" }] },
  {
    name: "pause, what it means",
    scene: "paused: restore-suspected",
    page: "overview",
    steps: [click("main button", "What this means")],
  },
  {
    name: "confirm a restore",
    scene: "paused: restore-suspected",
    page: "overview",
    steps: [click("main button", "Confirm the restore")],
  },
];
