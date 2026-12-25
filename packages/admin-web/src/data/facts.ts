/**
 * What the page shows besides the facts `ui-admin` already has. Everything a server does not tell is
 * null, and then the page says less instead of guessing.
 */
import type { DiskFacts, ServerFacts } from "@obsidockd/ui-admin";

/** Two versions of one file that the server kept, because they could not be combined. */
export interface ConflictFacts {
  readonly id: string;
  readonly vaultName: string;
  /** The file as it is on the server. */
  readonly path: string;
  /** The second copy. */
  readonly copyPath: string;
  /** The device the conflict copy came from. */
  readonly deviceName: string | null;
  readonly madeAt: number | null;
  /** The two texts. Null: the files are not text, or their content was not sent. */
  readonly text: { readonly server: string; readonly copy: string } | null;
}

/** What a file held at one time. Only text is ever told. */
export interface ContentFacts {
  readonly path: string;
  readonly sizeBytes: number;
  readonly kind: "text" | "binary" | "too-large" | "not-kept";
  readonly text: string | null;
}

export interface UndoPointFacts {
  readonly id: string;
  readonly vaultName: string;
  /** The time the vault was put back to. */
  readonly restoredTo: number;
  readonly madeAt: number;
  /** A restore that is still running. A total of 0: the server does not count its files. */
  readonly running: { readonly done: number; readonly total: number } | null;
  readonly left: readonly { readonly path: string; readonly why: string }[];
}

export type ActivityKind =
  | "create"
  | "edit"
  | "merge"
  | "conflict-copy"
  | "move"
  | "delete"
  | "restore"
  | "server-disk";

/** One committed change, newest first. */
export interface ActivityFacts {
  readonly id: string;
  readonly kind: ActivityKind;
  /** The device or place it came from, as a name. */
  readonly by: string;
  readonly path: string;
  readonly at: number;
}

export interface BackupFacts {
  readonly lastAt: number | null;
  readonly place: string | null;
  readonly files: number | null;
}

/** How the server was started. It decides which commands the page shows. */
export const RUNS_IN = ["docker", "try", "direct"] as const;
export type RunsIn = (typeof RUNS_IN)[number];

/** Whether a newer version of the server exists, as the server found out by asking GitHub. */
export interface UpdateFacts {
  /** The version that runs. */
  readonly current: string;
  /** `off-by-setting`: turned off where the server is started. The page cannot turn it on. */
  readonly check: "on" | "off" | "off-by-setting";
  readonly checkedAt: number | null;
  /** Null: not checked yet, or the check is off. */
  readonly result: "newer" | "current" | "not-reached" | null;
  /** A version newer than the one that runs: three numbers, read by the server and again here. */
  readonly latest: string | null;
  /** The owner hid the notice for that version. */
  readonly dismissed: boolean;
  readonly runsIn: RunsIn;
  /** The command that starts the server of a try again. Null: it is no try. */
  readonly start: string | null;
  /** The try has a data folder of its own, which its commands must name. */
  readonly withData: boolean;
}

export interface SettingFacts {
  readonly version: string | null;
  readonly address: string | null;
  /** True when the list of vaults was explicitly set where the server was started. */
  readonly vaultsExplicit?: boolean;
  readonly https: string | null;
  readonly historyDays: number | null;
  /** True: every version is kept, and nothing removes one. */
  readonly keepsEveryVersion: boolean;
  readonly deletesInOneGo: number | null;
  readonly deletesInOneDay: number | null;
  /** The colour set of this server for everybody who has chosen none. */
  readonly defaultSet: string | null;
  /** Null or left out: the server tells nothing about newer versions, so the page shows nothing. */
  readonly update?: UpdateFacts | null;
  /** The command that makes a backup. Null or left out: an older server, which names none. */
  readonly backup?: CommandFacts | null;
}

/** How the owner gets back in. */
export interface AccountFacts {
  /** Recovery codes that still work. */
  readonly codesLeft: number;
  readonly codesTotal: number;
  /** False: the codes there are now were never typed back, so nobody is known to have them. */
  readonly codesSaved: boolean;
  /** Null: the server does not tell, so the page offers nothing about an authenticator app. */
  readonly authenticator: AuthenticatorFacts | null;
  /** Null or left out: the server does not tell, so the page offers nothing about passkeys. */
  readonly passkeys?: PasskeysFacts | null;
}

/** One passkey the owner added. */
export interface PasskeyFacts {
  readonly id: string;
  readonly name: string;
  readonly addedAt: number | null;
  /** Null: it was not used yet. */
  readonly lastUsedAt: number | null;
  /** A password manager keeps it, and has it on the owner's other devices. */
  readonly synced: boolean;
  /** A key to plug in or to hold near. */
  readonly securityKey: boolean;
  /** The address it belongs to, as a name. */
  readonly address: string;
  /** False: it belongs to another address than the one this page was opened at. */
  readonly here: boolean;
}

/** Passkeys: a way in without the password. */
export interface PasskeysFacts {
  /** Whether the server takes passkeys at the address this page was opened at. */
  readonly here: boolean;
  /** Where it takes them, for a browser that comes this way. Null: nowhere. */
  readonly address: string | null;
  /** A passkey was shown a moment ago: a new password can be set without the old one. */
  readonly proved: boolean;
  /** Not more than this many can be added. */
  readonly most: number;
  readonly list: readonly PasskeyFacts[];
}

/** The authenticator app: a 6-digit code asked after the password. */
export interface AuthenticatorFacts {
  readonly on: boolean;
  /** Since when it is on. */
  readonly since: number | null;
  /** Its code, or a recovery code in its place, was given a moment ago: it is not asked again. */
  readonly proved: boolean;
}

export interface AdminFacts {
  readonly server: ServerFacts;
  /** False: the server does not say where a device stands. Then nothing is said about it. */
  readonly deviceStateKnown: boolean;
  /** Null: the server does not list them. */
  readonly conflicts: readonly ConflictFacts[] | null;
  readonly undoPoints: readonly UndoPointFacts[] | null;
  /** Null: the server does not list its newest changes. */
  readonly activity: readonly ActivityFacts[] | null;
  readonly backup: BackupFacts | null;
  /** How full the disk of the server is. Null: the server does not say. */
  readonly disk: DiskFacts | null;
  readonly settings: SettingFacts;
  /** Null: the server does not tell, so the page asks nothing about recovery codes. */
  readonly account: AccountFacts | null;
}

/** The first start. The server tells this before there is an admin. */
export interface FirstStartFacts {
  /** The command that prints the setup code. */
  readonly command: string;
  /** Whether this page was reached over HTTPS. */
  readonly secure: boolean;
  readonly address: string | null;
  /** How the server was started. Left out: an older server, which does not say. */
  readonly runsIn?: RunsIn;
  /** The try has a data folder of its own, which the command must name. */
  readonly withData?: boolean;
}

/** A command for the owner to run, as it fits how the server was started. */
export interface CommandFacts {
  readonly command: string;
  readonly runsIn: RunsIn;
  readonly withData: boolean;
}

/** The command that prints a code for a new password. */
export type ResetCommandFacts = CommandFacts;
