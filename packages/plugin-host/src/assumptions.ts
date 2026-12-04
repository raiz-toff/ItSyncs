/**
 * Every assumption about Obsidian that no document settles, in one place.
 *
 * Each flag names the experiment of the plan's `experiments.md` that answers it.
 * `DEFAULT_ASSUMPTIONS` takes the answer that cannot lose a user's content, even where the other
 * answer is more likely. Once an experiment has run on a platform, its result is copied into that
 * platform's flags. No other file may assume an undocumented behaviour of Obsidian.
 */
export interface ObsidianAssumptions {
  /**
   * X1-A. `Vault.process` on a note open in an editor keeps the typing not yet saved. While false,
   * an open note is changed through its editor.
   */
  readonly processIsSafeForOpenNote: boolean;
  /**
   * X1-C. Check-and-replace through the editor also works for a note open in two panes, in reading
   * view or in a pop-out window. While false, such a note is not changed until it is open in at
   * most one source view: the change waits for the retry timer.
   */
  readonly editorWayCoversEveryView: boolean;
  /**
   * X1-C, not in its step list yet. `Editor.getValue` answers the file's text with its own line
   * endings. While false, a note that holds a carriage return is not changed while it is open.
   */
  readonly editorKeepsLineEndings: boolean;
  /**
   * X2-C. A rename onto an existing path throws and changes nothing. While false, no closed file is
   * placed by a rename whose target could exist: the bytes go through `createBinary`, which is
   * documented to refuse an existing file. The price is a delete and a create event in place of a
   * rename, and a file that a kill can cut short (X5-A).
   */
  readonly renameRefusesExistingTarget: boolean;
  /**
   * X2, X8-A. A delete event for a path the host has never seen in this session is not a delete by
   * the user: the file left while the app was closed. While true, such an event is dropped, and the
   * scan makes the file a missing item.
   */
  readonly deleteOfUnseenPathIsNotReal: boolean;
  /**
   * X2-F, X8-D (question Q2). Delete events cannot be trusted on this vault, because another tool
   * manages it. While true, every delete event is dropped and a scan makes the file a missing item.
   */
  readonly deletesAreUntrusted: boolean;
  /**
   * X3-A, X3-B. The start answers `vault-hash` from remembered hashes (option B of A4). While false
   * every bound file is read at every start.
   */
  readonly useHashCacheAtStart: boolean;
  /**
   * X3-C. The largest file this device reads into memory, in bytes. Null is no limit. Half of the
   * largest size that passed three times replaces it.
   */
  readonly fileLimit: number | null;
  /**
   * X3-D. The size and time in the listing follow changes made outside Obsidian. While false, the
   * hash cache asks `adapter.stat` for each file.
   */
  readonly listedStatFollowsOutsideChanges: boolean;
  /**
   * X3-E. How far a modification time must lie before the moment its hash was computed for the
   * remembered hash to be trusted, in milliseconds.
   */
  readonly mtimeSettleMs: number;
  /** X3-B. The largest note hashed synchronously inside a `Vault.process` or editor block. */
  readonly syncHashLimit: number;
  /**
   * X5-C. A program that holds a file open keeps writing into it after it was renamed. While true,
   * a file moved aside is hashed a second time just before it is removed.
   */
  readonly writersFollowRename: boolean;
  /**
   * X6-A. The disk treats two spellings of one canonical key as one file. While true, a write or a
   * move to a path is refused while another spelling of it is listed.
   */
  readonly diskMayFoldNames: boolean;
  /**
   * X7-C. Vault events for changes made while the app was suspended arrive on return. While false,
   * a suspension of at least `rescanAfterSuspensionMs` is followed by a scan.
   */
  readonly eventsArriveAfterSuspension: boolean;
  readonly rescanAfterSuspensionMs: number;
  /**
   * X7-A. The app may be frozen or killed soon after it goes to the background, so no local change
   * starts there. While false, changes go on: a minimised desktop window must not stop syncing.
   */
  readonly holdChangesInBackground: boolean;
  /**
   * X7-D. Whether the host may run where no lock can be taken. While false, a platform without
   * Web Locks gets no sync until another guard is given.
   */
  readonly runWithoutLock: boolean;
  /**
   * X9-A, X7-B. A request with no answer may never settle. At most this many may be open, counting
   * abandoned ones. Beyond it a request is answered as a lost connection at once.
   */
  readonly maxOpenRequests: number;
  /**
   * X9-A, X7-B. After this long a request that never settled no longer counts as open, so a device
   * whose platform never ends one is not cut off until the app restarts, in milliseconds.
   */
  readonly forgetOpenRequestMs: number;
  /**
   * X9-C. The longest silence of the hint socket before it is taken for dead and opened again, in
   * milliseconds. Null trusts the platform to report a dead socket: the server's ping frames are
   * not visible to the web view, so a quiet vault is silent.
   */
  readonly hintSilenceLimitMs: number | null;
  /**
   * X4, not in its step list yet. How an error of the vault says that the disk is full: the `code`
   * of Node's errors on a desktop, and words of the message, in lower case, where an error has no
   * such code. An error these miss is an ordinary failure, tried again by the core's retry timer.
   */
  readonly fullDiskCodes: readonly string[];
  readonly fullDiskTexts: readonly string[];
}

/** The safe answers for a desktop. No experiment has been run, so every flag is an assumption. */
export const DEFAULT_ASSUMPTIONS: ObsidianAssumptions = {
  processIsSafeForOpenNote: false,
  editorWayCoversEveryView: false,
  editorKeepsLineEndings: false,
  renameRefusesExistingTarget: false,
  deleteOfUnseenPathIsNotReal: true,
  deletesAreUntrusted: false,
  useHashCacheAtStart: true,
  fileLimit: null,
  listedStatFollowsOutsideChanges: false,
  mtimeSettleMs: 2_000,
  syncHashLimit: 5 * 1024 * 1024,
  writersFollowRename: true,
  diskMayFoldNames: true,
  eventsArriveAfterSuspension: false,
  rescanAfterSuspensionMs: 60_000,
  holdChangesInBackground: false,
  runWithoutLock: false,
  maxOpenRequests: 8,
  forgetOpenRequestMs: 900_000,
  hintSilenceLimitMs: null,
  fullDiskCodes: ["ENOSPC", "EDQUOT"],
  fullDiskTexts: [
    "enospc",
    "edquot",
    "no space left on device",
    "not enough space",
    // NSFileWriteOutOfSpaceError, whose words are in the user's language.
    "code=640",
  ],
};

/** X3-C: a limit of 50 MB until the experiment has measured one. X7-A: no change in the background. */
export const PHONE_ASSUMPTIONS: ObsidianAssumptions = {
  ...DEFAULT_ASSUMPTIONS,
  fileLimit: 50 * 1024 * 1024,
  holdChangesInBackground: true,
};
