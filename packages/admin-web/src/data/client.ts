/**
 * How the page talks to a server. The page knows only this: a real client sends requests, and the
 * one of the demo and the tests answers by itself.
 *
 * An answer is one of three: done, refused with a reason, or none. Without an answer nobody knows
 * whether the thing was done, and the page says so.
 */
import type { HistoryFacts } from "@obsidockd/ui";
import type {
  DeletedFileFacts,
  DeletedSort,
  HistoryFileFacts,
  RestoreResultFacts,
  SetupProblem,
  StorageFacts,
} from "@obsidockd/ui-admin";
import type { AdminFacts, ContentFacts, FirstStartFacts, ResetCommandFacts } from "./facts.js";

export type Command =
  | {
      readonly kind:
        | "accept-hold"
        | "restore-hold"
        | "use-disk-version"
        | "web-delete"
        | "restore-file"
        | "restore-version"
        | "undo-vault-restore"
        | "delete-undo-point"
        | "remove-device"
        | "dismiss-alert"
        | "bring-alert-back"
        | "export-vault";
      readonly target: string;
    }
  | {
      readonly kind: "confirm-restore" | "adopt-volume" | "confirm-device-list" | "backup-now";
    }
  | { readonly kind: "rename-device"; readonly target: string; readonly name: string }
  | { readonly kind: "create-vault"; readonly name: string; readonly firstStart?: boolean }
  | { readonly kind: "rename-vault"; readonly target: string; readonly name: string }
  | { readonly kind: "restore-vault"; readonly target: string; readonly to: number }
  | { readonly kind: "set-default-set"; readonly set: string | null }
  /** Asks GitHub now whether a newer version exists. Refused with `too-soon` a moment after one. */
  | { readonly kind: "check-for-update" }
  | { readonly kind: "set-update-check"; readonly on: boolean }
  /** Hides the notice about one version, or shows it again. */
  | { readonly kind: "dismiss-update" | "show-update"; readonly target: string };

export type CommandKind = Command["kind"];

export type Answer =
  | { readonly kind: "done" }
  | {
      readonly kind: "refused";
      readonly reason: string;
      /** With `other-time`: what the server's clock showed, so the page can show it. */
      readonly serverTime?: number;
    }
  | { readonly kind: "no-answer" };

/**
 * What the server says it can do beyond the commands: the page shows no button for another.
 * `backup-now` and `export-vault` are commands a server may offer or not (spec 003).
 */
export type Offer =
  | CommandKind
  | "pair"
  | "sign-in"
  | "authenticator"
  | "passkeys"
  | "keep-conflict"
  | "deleted-files"
  | "storage"
  | "server-address";

/** One side of a conflict was kept, and what became of the conflict copy. */
export type KeepAnswer =
  | {
      readonly kind: "done";
      /**
       * `kept`: the copy is deleted. `delete-waits`: its delete waits under Decisions, as many
       * deletes do. `copy-not-deleted`: the file has the copy's content, and the copy is still there.
       */
      readonly outcome: "kept" | "delete-waits" | "copy-not-deleted";
    }
  | Exclude<Answer, { kind: "done" }>;

export interface DeletedPage {
  readonly files: readonly DeletedFileFacts[];
  /** Where the next page begins. Null: there is none. */
  readonly next: string | null;
  /** How many deleted files match, shown or not. */
  readonly total: number;
  /** False: sync is paused, and nothing is restored until it goes on. */
  readonly serving: boolean;
}

export type Read<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "no-answer" }
  | { readonly kind: "not-offered" };

export interface Snapshot {
  readonly phase:
    | "loading"
    | "ready"
    | "failed"
    | "not-offered"
    /** The admin's data on the server is gone or damaged. Devices sync on. */
    | "locked"
    | "signed-out"
    | "first-start"
    /** Signed in, and the recovery codes must be saved before anything else. */
    | "save-codes"
    /** Signed in with a recovery code in place of the authenticator app, which is still on. */
    | "lost-authenticator";
  readonly facts: AdminFacts | null;
  readonly firstStart: FirstStartFacts | null;
  /**
   * Signed out: whether the server takes passkeys at the address this page was opened at. It says
   * nothing about whether there is one. Left out: the server does not tell.
   */
  readonly passkeysHere?: boolean;
  /** Signed out: the command for a lost password. Left out: an older server, which does not say. */
  readonly reset?: ResetCommandFacts;
  /** The newest request got no answer. What is shown was loaded before. */
  readonly offline: boolean;
  readonly loadedAt: string | null;
}

export interface NewPairing {
  readonly id: string;
  readonly shortCode: string;
  readonly link: string | null;
  readonly worksForMinutes: number | null;
}

export type PairState =
  | { readonly kind: "waiting" }
  | { readonly kind: "expired" }
  | {
      readonly kind: "connected";
      readonly deviceName: string;
      readonly progress: { readonly done: number; readonly total: number } | null;
    };

export type PairAnswer =
  | { readonly kind: "made"; readonly pairing: NewPairing }
  | Exclude<Answer, { kind: "done" }>;

export type CodeAnswer =
  | { readonly kind: "ok" }
  | { readonly kind: "problem"; readonly problem: SetupProblem }
  | { readonly kind: "no-answer" };

/** A new set of recovery codes. This answer is the only time they are known. */
export type CodesAnswer =
  | { readonly kind: "made"; readonly codes: readonly string[] }
  | Exclude<Answer, { kind: "done" }>;

/** What is given besides the password where the authenticator app is on. */
export type SecondProof =
  /** The 6-digit code the app shows. */
  | { readonly kind: "authenticator"; readonly code: string }
  /** A recovery code in its place. It is used up. */
  | { readonly kind: "recovery-code"; readonly code: string };

/** What the server may ask for again before the authenticator app is changed. Null: not typed. */
export interface ChangeProof {
  readonly password: string | null;
  readonly second: SecondProof | null;
}

/** What an authenticator app is given to be set up. */
export interface AuthenticatorSetup {
  /** The key to type by hand: 32 letters and digits. */
  readonly key: string;
  /** The same as a link, which the QR code holds too. */
  readonly link: string;
  /** How the entry is called in the app: this server's address. */
  readonly name: string;
}

export type SetupAnswer =
  | { readonly kind: "made"; readonly setup: AuthenticatorSetup }
  | Exclude<Answer, { kind: "done" }>;

/** What the browser is given to find a passkey, or to make one. It is passed on as it is. */
export type PasskeyOptions = Readonly<Record<string, unknown>>;

export type PasskeyAsk =
  | { readonly kind: "asked"; readonly options: PasskeyOptions }
  | Exclude<Answer, { kind: "done" }>;

export interface SelfTest {
  readonly reached: boolean;
  /** The exact cause when it was not reached. */
  readonly cause: string | null;
}

export interface FilePage {
  readonly files: readonly HistoryFileFacts[];
  /** Where the next page begins. Null: there is none. */
  readonly next: string | null;
}

export interface HistoryPage {
  readonly facts: HistoryFacts;
  readonly next: string | null;
}

export interface AdminClient {
  getSnapshot(): Snapshot;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<void>;
  /**
   * Asks the server, cheaply, whether anything changed, and loads everything again only when it did:
   * a device that connects is on the page within two seconds.
   */
  check(): Promise<void>;
  /** False: this server does not do it. The page then shows no button that would only be refused. */
  offers(kind: Offer): boolean;
  act(command: Command): Promise<Answer>;
  files(find: string, after: string | null): Promise<Read<FilePage>>;
  history(fileId: string, after: string | null): Promise<Read<HistoryPage>>;
  version(revision: string): Promise<Read<ContentFacts>>;
  conflictContents(
    id: string,
  ): Promise<Read<{ readonly server: ContentFacts; readonly copy: ContentFacts }>>;
  /** Keeps one side of a conflict, naming the two versions the page showed. */
  keepConflict(id: string, side: "file" | "copy"): Promise<KeepAnswer>;
  /** The space each vault takes. The space of the disk comes with the facts. */
  storage(): Promise<Read<StorageFacts>>;
  deleted(
    vault: string,
    find: string,
    sort: DeletedSort,
    after: string | null,
  ): Promise<Read<DeletedPage>>;
  /**
   * Puts deleted files back. One result for each file, in the order asked. `told` is called as they
   * come, for a count. A file the server gave no answer for is "not restored" with that reason.
   */
  restoreDeleted(
    vault: string,
    files: readonly Pick<DeletedFileFacts, "id" | "base" | "path">[],
    told?: (done: number) => void,
  ): Promise<readonly RestoreResultFacts[]>;
  /** `again`: the device that is connected again, whose older entry the new one replaces. */
  pair(vaultId: string, again?: string): Promise<PairAnswer>;
  pairState(id: string): Promise<Read<PairState>>;
  /**
   * Where the authenticator app is on, the password alone is refused with `authenticator-needed`.
   * The page then asks for `second` and calls this again with both.
   */
  signIn(password: string, second?: SecondProof | null): Promise<Answer>;
  signOut(everywhere: boolean): Promise<Answer>;
  changePassword(current: string, password: string): Promise<Answer>;
  /**
   * Makes a new set of recovery codes. Every code from before stops working. The server wants the
   * password again when it was given a while ago: then it refuses with `reauth-needed`, and the page
   * asks for the password and calls this with it.
   */
  newRecoveryCodes(password: string | null): Promise<CodesAnswer>;
  /** One code of the new set, typed back. It is not used up. */
  confirmRecoveryCodes(code: string): Promise<Answer>;
  /**
   * A forgotten password: one recovery code allows a new one, and signs in. Where the authenticator
   * app is on, its code is needed too: without it the answer is `authenticator-needed`.
   */
  recover(code: string, password: string, authenticator?: string | null): Promise<Answer>;
  /**
   * Asks for a key to set an authenticator app up with. Nothing is on or off by it. The server may
   * refuse with `reauth-needed` (the password is asked again) or `authenticator-needed` (the code of
   * the app that is on, or a recovery code).
   */
  setUpAuthenticator(proof: ChangeProof): Promise<SetupAnswer>;
  /** The first code of the app that was set up turns it on. */
  turnOnAuthenticator(code: string, password: string | null): Promise<Answer>;
  turnOffAuthenticator(proof: ChangeProof): Promise<Answer>;
  /** The owner chose what to do about an app that can't be used: the page goes on. */
  settleLostAuthenticator(): void;
  /**
   * Asks the server for a question a passkey can answer. Signed out, the answer signs in
   * (`signInWithPasskey`). Signed in, it shows the passkey again (`proveWithPasskey`).
   */
  askPasskey(): Promise<PasskeyAsk>;
  /** A passkey alone signs in. `passkey` is what the browser gave for the question. */
  signInWithPasskey(passkey: unknown): Promise<Answer>;
  /** A passkey shown again counts as the password given again, and as the second proof. */
  proveWithPasskey(passkey: unknown): Promise<Answer>;
  /**
   * Asks for what the browser needs to make a passkey. Nothing is added by it. The server may ask
   * for the same proofs as before a change of the authenticator app.
   */
  setUpPasskey(proof: ChangeProof): Promise<PasskeyAsk>;
  /** The passkey the browser made, with the name the owner gave it. */
  addPasskey(passkey: unknown, name: string): Promise<Answer>;
  renamePasskey(id: string, name: string): Promise<Answer>;
  removePasskey(id: string, proof: ChangeProof): Promise<Answer>;
  /**
   * A new password without the old one, for an owner who showed a passkey a moment ago. Without
   * that the server refuses with `passkey-needed`.
   */
  setPasswordByPasskey(password: string): Promise<Answer>;
  /** Everything lost: the code a command on the server printed allows a new password. */
  resetWithServerCode(code: string, password: string): Promise<Answer>;
  checkCode(code: string): Promise<CodeAnswer>;
  selfTest(address: string): Promise<Read<SelfTest>>;
  createAdmin(password: string, address?: string | null): Promise<Answer>;
  setServerAddress(address: string | null, proof: ChangeProof): Promise<Answer>;
}
