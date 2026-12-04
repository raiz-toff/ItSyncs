/**
 * What stands between a vault and its sync (specs/005-plugin-safety): the pause, another sync tool on
 * the same vault, the preview of the first sync, the note of a test vault, and the consent of an early
 * version.
 *
 * Answers (constitution X): Is my data safe? Is it synced? What went wrong, and what do I do?
 *
 * Sync never stops without words: each reason it does not run is a status of its own, with one
 * button. Nothing here decides anything. The host holds the facts and takes the actions.
 */
import { bytes, count, plural } from "../format.js";
import { icon } from "../icons.js";
import type { NativeBlock, NativeDialog } from "../native.js";
import { type ButtonVm, button, type NoticeVm } from "../parts.js";
import { type Action, h, type VElement, withAction } from "../tree.js";
import type { SettingRowVm, SettingsVm } from "./settings.js";
import type { StatusVm } from "./status.js";

/** The kinds of action these screens ask for, beside `DEVICE_ACTION_KINDS`. */
export const SAFETY_ACTION_KINDS = [
  "pause-sync",
  "resume-sync",
  "toggle-pause",
  "review-other-sync",
  "other-sync-understand",
  "accept-other-sync",
  "first-sync-understand",
  "first-sync-again",
  "about-test-vault",
  "copy-test-vault-note",
  "about-early-version",
  "early-version-backup",
  "accept-early-version",
  "open-backup-help",
] as const;
export type SafetyActionKind = (typeof SAFETY_ACTION_KINDS)[number];

/** Commands of the command palette, beside `DEVICE_COMMANDS`. */
export const SAFETY_COMMANDS = [
  { name: "Pause sync", action: { kind: "pause-sync" } },
  { name: "Resume sync", action: { kind: "resume-sync" } },
] as const;

const CLOSE: Action = { kind: "close" };
const TICK_FIRST = "Tick the box above first.";

// Why sync does not run.

export type TestVaultRefusal = "no-note" | "unreadable" | "first-line";

/** The one reason sync does not run now, where the reason is the person's or the plugin's own. */
export type SyncHold =
  | { readonly kind: "paused" }
  | {
      readonly kind: "test-vault-note";
      readonly why: TestVaultRefusal;
      readonly note: string;
      readonly line: string;
    }
  | { readonly kind: "early-version"; readonly appName: string }
  | { readonly kind: "other-sync"; readonly tools: readonly string[] }
  | { readonly kind: "first-sync" };

function listOf(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "another sync tool";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function testVaultWhat(hold: Extract<SyncHold, { kind: "test-vault-note" }>): string {
  switch (hold.why) {
    case "no-note":
      return `The note "${hold.note}" is not in the top folder of this vault.`;
    case "unreadable":
      return `The note "${hold.note}" is in this vault, but it can't be read.`;
    case "first-line":
      return `The first line of the note "${hold.note}" is not exactly "${hold.line}".`;
    default:
      return hold.why satisfies never;
  }
}

interface HoldWords {
  readonly label: string;
  readonly line: string;
  readonly what: string;
  readonly safe: string;
  readonly todo: string;
  readonly tone: StatusVm["tone"];
  readonly icon: StatusVm["icon"];
  readonly button: ButtonVm;
}

function holdWords(hold: SyncHold): HoldWords {
  switch (hold.kind) {
    case "paused":
      return {
        label: "Paused",
        line: "Nothing is sent or received until you resume.",
        what: "You paused sync on this device.",
        safe: "Your files stay as they are. What you write is saved here and is sent when you resume. Changes from your other devices wait on the server.",
        todo: "Resume sync when you are ready.",
        tone: "quiet",
        icon: "circle-pause",
        button: button("Resume sync", { kind: "resume-sync" }, "main"),
      };
    case "test-vault-note":
      return {
        label: "Test-vault note missing",
        line: "Sync is off until the note is back.",
        what: `${testVaultWhat(hold)} This early version syncs only a vault that says with this note that it is a test vault.`,
        safe: "Nothing in this vault is read, changed or sent. Your files and unsent changes are kept.",
        todo: `Put the note back: a note named "${hold.note}" in the top folder, whose first line is "${hold.line}". Sync then starts again by itself.`,
        tone: "attention",
        icon: "triangle-alert",
        button: button("What to do", { kind: "about-test-vault" }, "main"),
      };
    case "early-version":
      return {
        label: "Not started",
        line: "Read one note about this early version first.",
        what: `${hold.appName} has not started in this vault, because you have not yet read what an early version means for your notes.`,
        safe: "Nothing in this vault is read, changed or sent.",
        todo: "Read the note and choose.",
        tone: "attention",
        icon: "triangle-alert",
        button: button("Read and choose", { kind: "about-early-version" }, "main"),
      };
    case "other-sync":
      return {
        label: "Waiting for your answer",
        line: "Another sync tool was found on this vault.",
        what: `This vault also looks synced by ${listOf(hold.tools)}. Two sync tools on one vault can undo each other's work.`,
        safe: "Nothing is sent or received until you choose. Your files stay as they are.",
        todo: "Read what was found, then choose.",
        tone: "attention",
        icon: "triangle-alert",
        button: button("Review", { kind: "review-other-sync" }, "main"),
      };
    case "first-sync":
      return {
        label: "First sync not started",
        line: "Nothing is sent or received yet.",
        what: "This device is connected to the server, and the first sync has not been started.",
        safe: "Your files are on this device only. Nothing was sent, received or changed.",
        todo: "Look at what the first sync will do, then start it.",
        tone: "quiet",
        icon: "circle-pause",
        button: button("Review first sync", { kind: "connect" }, "main"),
      };
    default:
      return hold satisfies never;
  }
}

/**
 * The status while sync is held: the same shape as every status, so the status bar, the ribbon, the
 * panel and the settings all say it. With no hold it is the status as it was.
 */
export function holdStatus(base: StatusVm, hold: SyncHold | null): StatusVm {
  if (hold === null) return base;
  const { tone, icon: mark, button: act, ...words } = holdWords(hold);
  return {
    ...base,
    ...words,
    headline: words.label,
    kind: "waiting",
    tone,
    icon: mark,
    turns: false,
    attention: 0,
    extra: [],
    progress: null,
    buttons: [act],
  };
}

// Pause and resume.

/** The switch beside the status in the status bar: one press pauses, one resumes. */
export function pauseSwitchView(paused: boolean): VElement {
  const label = paused ? "Resume sync" : "Pause sync";
  return withAction(
    h(
      "button",
      {
        type: "button",
        class: "itsyncs-status itsyncs-pause-switch",
        title: paused ? "Sync is paused. Press to resume." : "Pause sync on this device",
        "aria-pressed": paused ? "true" : "false",
      },
      paused ? h("span", {}, "Resume") : icon("circle-pause"),
      h("span", { class: "itsyncs-sr" }, paused ? " sync. Sync is paused." : label),
    ),
    { kind: paused ? "resume-sync" : "pause-sync" },
  );
}

const ROW = {
  more: null,
  time: null,
  paths: [],
  buttons: [],
  toggle: null,
  toggleAction: "",
  details: null,
} as const;

export function pauseRow(paused: boolean): SettingRowVm {
  return {
    ...ROW,
    id: "pause",
    name: "Pause sync",
    description: paused
      ? "Sync is paused on this device. Nothing is sent or received until you turn this off."
      : "Stops sending and receiving on this device until you turn it off. It stays paused when Obsidian restarts.",
    more: "Nothing is lost while sync is paused. What you write stays in your files and is sent when you resume. What your other devices change waits on the server.",
    toggle: paused,
    toggleAction: "toggle-pause",
  };
}

export const PAUSE = {
  paused: (): NoticeVm => ({
    tone: "info",
    icon: "circle-pause",
    title: "Sync is paused",
    text: "Nothing is sent or received until you resume. Your files stay as they are.",
    button: button("Resume", { kind: "resume-sync" }),
    secondsShown: 8,
  }),
  resumed: "Sync resumed. Changes made while it was paused are synced now.",
  /** "Sync now" while paused does not sync. */
  syncNow: (): NoticeVm => ({
    tone: "info",
    icon: "circle-pause",
    title: "Sync is paused",
    text: "Resume sync first. Nothing was sent or received.",
    button: button("Resume", { kind: "resume-sync" }),
    secondsShown: 8,
  }),
  notConnected: "This vault is not connected to a server yet, so there is nothing to pause.",
  notKept: "The change could not be kept on this device, so nothing changed.",
} as const;

// Another sync tool on the same vault.

/** One sign of another sync tool, in words. */
export interface OtherSyncVm {
  readonly id: string;
  /** The tool, by the name its own users know. */
  readonly name: string;
  /** What was seen, in one sentence. */
  readonly seen: string;
  /** What can go wrong, in one sentence. */
  readonly risk: string;
}

export const OTHER_SYNC = {
  title: (n: number): string =>
    n === 1 ? "Another sync tool on this vault" : "Other sync tools on this vault",
  lead: "Before sync starts here, please read this. Nothing has been sent, received or changed.",
  advice:
    "The safe setup is one sync tool for one vault. Turn the other one off for this vault, or move the vault out of the folder it syncs. This plugin changes nothing of the other tool.",
  understand: "I understand the risk, and I want both on this vault",
  accepted: "You chose to sync this vault although another sync tool was found.",
  keepOff: "Keep sync off",
  syncAnyway: "Sync anyway",
  notice: (tools: readonly string[]): NoticeVm => ({
    tone: "attention",
    icon: "triangle-alert",
    title: "Sync has not started",
    text: `This vault also looks synced by ${listOf(tools)}. Nothing is sent or received until you choose.`,
    button: button("Review", { kind: "review-other-sync" }),
    secondsShown: null,
  }),
} as const;

/** What was found and what can go wrong, as parts of a dialog. Each risk is said once. */
export function otherSyncBlocks(found: readonly OtherSyncVm[]): NativeBlock[] {
  if (found.length === 0) return [];
  const risks = [...new Set(found.map((each) => each.risk))];
  return [
    { kind: "facts", rows: found.map((each) => [each.name, each.seen] as const) },
    ...risks.map((risk) => ({ kind: "problem", text: risk }) as const),
  ];
}

/**
 * The question before sync starts beside another sync tool. The safe button has the first focus,
 * and "Sync anyway" works only after the tick. Once answered, the same words can be read again.
 */
export function otherSyncDialog(
  found: readonly OtherSyncVm[],
  state: { readonly understood: boolean; readonly accepted: boolean },
): NativeDialog {
  const blocks: NativeBlock[] = [
    { kind: "text", text: state.accepted ? OTHER_SYNC.accepted : OTHER_SYNC.lead, muted: true },
    ...otherSyncBlocks(found),
    { kind: "text", text: OTHER_SYNC.advice, muted: false },
  ];
  if (state.accepted) {
    return {
      id: "other-sync",
      title: OTHER_SYNC.title(found.length),
      blocks,
      buttons: [button("Close", CLOSE, "main"), button("Pause sync", { kind: "pause-sync" })],
      focus: 0,
      dismiss: CLOSE,
      wide: false,
    };
  }
  return {
    id: "other-sync",
    title: OTHER_SYNC.title(found.length),
    blocks: [
      ...blocks,
      {
        kind: "toggle",
        label: OTHER_SYNC.understand,
        on: state.understood,
        action: { kind: "other-sync-understand" },
      },
    ],
    buttons: [
      button(OTHER_SYNC.keepOff, CLOSE, "main"),
      button(
        OTHER_SYNC.syncAnyway,
        { kind: "accept-other-sync" },
        "plain",
        state.understood ? null : TICK_FIRST,
      ),
    ],
    focus: 0,
    dismiss: CLOSE,
    wide: false,
  };
}

/** The settings row that names what was found. Null when nothing was. */
export function otherSyncRow(
  found: readonly OtherSyncVm[],
  accepted: boolean,
): SettingRowVm | null {
  if (found.length === 0) return null;
  const names = listOf(found.map((each) => each.name));
  return {
    ...ROW,
    id: "other-sync",
    name: OTHER_SYNC.title(found.length),
    description: accepted
      ? `${names}. You chose to sync anyway.`
      : `${names}. Sync waits for your answer.`,
    buttons: [{ ...button("Review", { kind: "review-other-sync" }), short: "Review" }],
  };
}

/** The settings with the status as it is held, and the rows of this file after the others. */
export function safetySettings(
  vm: SettingsVm,
  extra: { readonly status: StatusVm; readonly rows: readonly (SettingRowVm | null)[] },
): SettingsVm {
  const rows = extra.rows.filter((row): row is SettingRowVm => row !== null);
  return { ...vm, status: extra.status, rows: [...vm.rows, ...rows] };
}

// The first sync, before it starts.

export interface SideCount {
  readonly files: number;
  readonly bytes: number;
}

export type FirstSyncWarning = "different-vaults" | "device-empty" | "server-empty";

export interface FirstSyncFacts {
  readonly serverName: string | null;
  readonly vaultName: string | null;
  /** `comparing` while the two sides are read, `compared` with numbers, `not-compared` without. */
  readonly state: "comparing" | "compared" | "not-compared";
  readonly progress: { readonly done: number; readonly total: number | null } | null;
  /** The files of this vault that sync. */
  readonly local: SideCount;
  /** The files of the server's vault. Null when the server did not list them. */
  readonly server: SideCount | null;
  readonly onlyHere: SideCount;
  readonly onlyServer: SideCount;
  readonly different: SideCount;
  readonly same: SideCount;
  /** Files with one path in both places that are too large to read here, so they were not compared. */
  readonly notCompared: number;
  /** Files of the server that this device will not take: too large, in a skipped folder, or a name it cannot hold. */
  readonly staysOnServer: number;
  /** Files here that are not sent: in a folder this device skips. */
  readonly staysHere: number;
  /** Why the server's files are not known. */
  readonly whyNotCompared: "old-server" | "offline" | "refused" | null;
  readonly warning: FirstSyncWarning | null;
  readonly understood: boolean;
  readonly otherSync: readonly OtherSyncVm[];
  readonly otherSyncUnderstood: boolean;
}

const filesOf = (n: number): string => plural(n, "{n} file", "{n} files");

function groupLine(side: SideCount, then: string): string {
  return side.files === 0 ? "None." : `${filesOf(side.files)}, ${bytes(side.bytes)}. ${then}`;
}

export const FIRST_SYNC = {
  title: "Before the first sync",
  start: "Start first sync",
  notNow: "Not now",
  again: "Compare again",
  folders: "Choose folders to skip on this device",
  comparing: (vault: string | null, server: string | null): string =>
    vault === null || server === null
      ? "This vault is being compared with the server. Nothing is sent or changed while this runs."
      : `This vault is being compared with "${vault}" on ${server}. Nothing is sent or changed while this runs.`,
  compared: "This is what the first sync will do. Nothing has been sent or changed yet.",
  wait: "The comparison is still running.",
  nothingDeleted: "Nothing is deleted, here or on the server.",
  bothKept: "If a file differs, both versions are kept.",
  sameLeft: "A file that is the same in both places is left as it is.",
  backup: "If this vault has notes you care about, make a backup copy first.",
  notCompared: (why: FirstSyncFacts["whyNotCompared"]): string => {
    if (why === "old-server") {
      return "This server is an older version and cannot list its files before the first sync. So the two sides were not compared, and this screen cannot tell you whether this is the right vault.";
    }
    if (why === "offline") {
      return "The server did not answer, so the two sides were not compared. Check the connection and compare again.";
    }
    return "The server did not give its list of files, so the two sides were not compared.";
  },
  check: (vault: string | null, server: string | null): string =>
    vault === null || server === null
      ? "Make sure this is the vault you mean, on both sides."
      : `Make sure "${vault}" on ${server} is the vault you mean.`,
  warning: (facts: FirstSyncFacts): string | null => {
    const vault = facts.vaultName === null ? "The server's vault" : `"${facts.vaultName}"`;
    switch (facts.warning) {
      case null:
        return null;
      case "different-vaults": {
        const common = facts.same.files + facts.different.files + facts.notCompared;
        const shared =
          common === 0
            ? "No file here has the same path as a file on the server."
            : plural(
                common,
                "Only {n} file here has the same path as a file on the server.",
                "Only {n} files here have the same path as a file on the server.",
              );
        return `These look like two different vaults. ${shared} If you start, the two sets of files become one vault on every device. Nothing is deleted, but taking them apart again is work.`;
      }
      case "device-empty":
        return `This vault is empty, and ${vault} on the server holds ${filesOf(facts.onlyServer.files)} (${bytes(facts.onlyServer.bytes)}). If you start, they are downloaded into this vault. If you meant to open another vault in Obsidian, stop here.`;
      case "server-empty":
        return `${vault} on the server is empty, and this vault holds ${filesOf(facts.onlyHere.files)} (${bytes(facts.onlyHere.bytes)}). If you start, they are all sent to the server. If you meant another vault on the server, stop here.`;
      default:
        return facts.warning satisfies never;
    }
  },
  understand: (warning: FirstSyncWarning): string =>
    warning === "different-vaults"
      ? "These belong together. Make one vault of them"
      : warning === "device-empty"
        ? "Yes, download them into this vault"
        : "Yes, send this vault to the server",
} as const;

/** Why "Start first sync" does nothing now, or null when it works. */
export function firstSyncOff(facts: FirstSyncFacts): string | null {
  if (facts.state === "comparing") return FIRST_SYNC.wait;
  if (facts.warning !== null && !facts.understood) return TICK_FIRST;
  if (facts.otherSync.length > 0 && !facts.otherSyncUnderstood) return TICK_FIRST;
  return null;
}

function comparedBlocks(facts: FirstSyncFacts): NativeBlock[] {
  const rows: (readonly [string, string])[] = [
    ["Only on this device", groupLine(facts.onlyHere, "They are sent to the server.")],
    ["Only on the server", groupLine(facts.onlyServer, "They are downloaded to this device.")],
    [
      "Different in both places",
      groupLine(facts.different, "Both versions are kept: one of them as a conflict copy."),
    ],
    ["The same in both places", groupLine(facts.same, "They are left as they are.")],
  ];
  if (facts.notCompared > 0) {
    rows.push([
      "Not compared",
      plural(
        facts.notCompared,
        "{n} file is too large to read on this device. It stays as it is.",
        "{n} files are too large to read on this device. They stay as they are.",
      ),
    ]);
  }
  rows.push(
    ["To send", bytes(facts.onlyHere.bytes)],
    ["To download", bytes(facts.onlyServer.bytes)],
  );
  const points: string[] = [FIRST_SYNC.nothingDeleted];
  if (facts.staysOnServer > 0) {
    points.push(
      plural(
        facts.staysOnServer,
        "{n} file of the server is not downloaded here: it is larger than this device's limit, in a folder you skip, or has a name this device cannot hold. It stays on the server.",
        "{n} files of the server are not downloaded here: they are larger than this device's limit, in a folder you skip, or have a name this device cannot hold. They stay on the server.",
      ),
    );
  }
  if (facts.staysHere > 0) {
    points.push(
      plural(
        facts.staysHere,
        "{n} file here is in a folder you skip. It stays on this device only.",
        "{n} files here are in folders you skip. They stay on this device only.",
      ),
    );
  }
  return [
    { kind: "facts", rows },
    { kind: "points", lines: points },
  ];
}

function notComparedBlocks(facts: FirstSyncFacts): NativeBlock[] {
  return [
    { kind: "text", text: FIRST_SYNC.notCompared(facts.whyNotCompared), muted: false },
    {
      kind: "facts",
      rows: [
        ["This vault", `${filesOf(facts.local.files)}, ${bytes(facts.local.bytes)}`],
        ["On the server", "Not known"],
      ],
    },
    { kind: "text", text: FIRST_SYNC.check(facts.vaultName, facts.serverName), muted: false },
    {
      kind: "points",
      lines: [FIRST_SYNC.nothingDeleted, FIRST_SYNC.sameLeft, FIRST_SYNC.bothKept],
    },
  ];
}

/**
 * The third step of connecting: what the first sync will do, in numbers, before anything is done.
 * With a warning, the safe button has the first focus and "Start first sync" waits for a tick.
 */
export function firstSyncDialog(facts: FirstSyncFacts): NativeDialog {
  const blocks: NativeBlock[] = [{ kind: "steps", step: 3, of: 3 }];
  if (facts.state === "comparing") {
    const { progress } = facts;
    const known = progress !== null && progress.total !== null && progress.total > 0;
    blocks.push(
      {
        kind: "text",
        text: FIRST_SYNC.comparing(facts.vaultName, facts.serverName),
        muted: true,
      },
      {
        kind: "progress",
        progress: {
          words:
            progress === null
              ? "Reading the two lists of files"
              : known
                ? `Compared ${count(progress.done)} of ${count(progress.total as number)} files`
                : `Read ${count(progress.done)} files`,
          percent: known
            ? Math.min(100, ((progress?.done ?? 0) / (progress?.total as number)) * 100)
            : null,
        },
      },
    );
  } else if (facts.state === "compared") {
    blocks.push({ kind: "text", text: FIRST_SYNC.compared, muted: true }, ...comparedBlocks(facts));
  } else blocks.push(...notComparedBlocks(facts));
  const warning = facts.state === "compared" ? FIRST_SYNC.warning(facts) : null;
  if (warning !== null && facts.warning !== null) {
    blocks.push(
      { kind: "problem", text: warning },
      {
        kind: "toggle",
        label: FIRST_SYNC.understand(facts.warning),
        on: facts.understood,
        action: { kind: "first-sync-understand" },
      },
    );
  }
  if (facts.otherSync.length > 0) {
    blocks.push(
      {
        kind: "text",
        text: `${OTHER_SYNC.title(facts.otherSync.length)}. ${OTHER_SYNC.advice}`,
        muted: false,
      },
      ...otherSyncBlocks(facts.otherSync),
      {
        kind: "toggle",
        label: OTHER_SYNC.understand,
        on: facts.otherSyncUnderstood,
        action: { kind: "other-sync-understand" },
      },
    );
  }
  blocks.push({
    kind: "more",
    label: "What the first sync does",
    lines: [
      FIRST_SYNC.sameLeft,
      "If this device has text that the server never had, both versions are kept.",
      FIRST_SYNC.backup,
    ],
  });
  const careful = warning !== null || facts.otherSync.length > 0;
  const buttons: ButtonVm[] = [
    button(FIRST_SYNC.start, { kind: "pair-start" }, "main", firstSyncOff(facts)),
    button(FIRST_SYNC.notNow, { kind: "pair-cancel" }),
  ];
  if (facts.state !== "comparing") {
    buttons.push(button(FIRST_SYNC.again, { kind: "first-sync-again" }));
  }
  buttons.push(button(FIRST_SYNC.folders, { kind: "choose-folders" }, "link"));
  return {
    id: "pair",
    title: FIRST_SYNC.title,
    blocks,
    buttons,
    focus: careful ? 1 : 0,
    dismiss: { kind: "pair-cancel" },
    wide: false,
  };
}

// The note of a test vault.

export const TEST_VAULT = {
  notice: (hold: Extract<SyncHold, { kind: "test-vault-note" }>): NoticeVm => ({
    tone: "attention",
    icon: "triangle-alert",
    title: "Sync is off in this vault",
    text: `${testVaultWhat(hold)} Your files are untouched.`,
    button: button("What to do", { kind: "about-test-vault" }),
    secondsShown: null,
  }),
  back: "The test-vault note is back. Sync is on again.",
  copied: "The name and the first line of the note are copied.",
} as const;

/** What the missing note means and how to put it back. It offers no button that makes the note. */
export function testVaultDialog(
  hold: Extract<SyncHold, { kind: "test-vault-note" }>,
  appName: string,
): NativeDialog {
  return {
    id: "test-vault",
    title: "Sync is off in this vault",
    blocks: [
      { kind: "problem", text: testVaultWhat(hold) },
      {
        kind: "text",
        text: `${appName} is an early version. It syncs only a vault that says, with one note, that it was made for testing. Without that note it does nothing here: nothing is read, changed or sent, and your files stay as they are.`,
        muted: false,
      },
      {
        kind: "facts",
        rows: [
          ["Name of the note", hold.note],
          ["Where", "The top folder of this vault"],
          ["Its first line", hold.line],
        ],
      },
      {
        kind: "text",
        text: "If you deleted the note by mistake, put it back from the trash. Or make a new note with exactly this name and this first line.",
        muted: false,
      },
      {
        kind: "points",
        lines: ["Sync then starts again by itself. No restart is needed."],
      },
      {
        kind: "text",
        text: "Make the note only in a vault of copies, never in the vault with your real notes.",
        muted: true,
      },
    ],
    buttons: [
      button("Close", CLOSE, "main"),
      button("Copy name and first line", { kind: "copy-test-vault-note" }),
    ],
    focus: 0,
    dismiss: CLOSE,
    wide: false,
  };
}

/** The settings of a vault whose note is missing: the same words, and nothing to set. */
export function testVaultRow(hold: Extract<SyncHold, { kind: "test-vault-note" }>): SettingRowVm {
  return {
    ...ROW,
    id: "test-vault",
    name: "Test-vault note",
    description: `${testVaultWhat(hold)} Sync is off until it is back.`,
    buttons: [{ ...button("What to do", { kind: "about-test-vault" }), short: "What to do" }],
  };
}

// The consent of an early version.

/** Obsidian's own page on backups. */
export const BACKUP_HELP = "https://help.obsidian.md/backup";

/** Where the guides are. The dialog shows it as text. */
export const GUIDE_ADDRESS = "https://github.com/raiz-toff/ItSyncs";

export const EARLY_VERSION = {
  accepted: "Thank you. You can connect this vault to your server now.",
} as const;

/** Asked once in each vault, before the plugin does anything in it. */
export function earlyVersionDialog(appName: string, hasBackup: boolean): NativeDialog {
  return {
    id: "early-version",
    title: `${appName} is an early version`,
    blocks: [
      {
        kind: "text",
        text: `${appName} keeps this vault the same on your devices, through a server that you run yourself. This is an early version: it has been tested with care, but not yet by many people on many kinds of vaults.`,
        muted: false,
      },
      {
        kind: "text",
        text: "Make a backup of this vault before the first sync, and keep making backups. Sync is not a backup: a mistake made on one device is copied to the others.",
        muted: false,
      },
      {
        kind: "text",
        text: "There is no end-to-end encryption. Whoever runs the server can read your notes on it. Use a server that you trust, at an address that starts with https.",
        muted: false,
      },
      {
        kind: "points",
        lines: ["Nothing in this vault is read, changed or sent until you continue here."],
      },
      { kind: "text", text: `The guide: ${GUIDE_ADDRESS}`, muted: true },
      {
        kind: "toggle",
        label: "I have a backup of this vault",
        on: hasBackup,
        action: { kind: "early-version-backup" },
      },
    ],
    buttons: [
      button("Continue", { kind: "accept-early-version" }, "main", hasBackup ? null : TICK_FIRST),
      button("How to make a backup", { kind: "open-backup-help" }),
      button("Not now", CLOSE),
    ],
    focus: 1,
    dismiss: CLOSE,
    wide: false,
  };
}
