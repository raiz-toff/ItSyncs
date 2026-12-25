/**
 * The plugin, once a vault has said that it is a test vault: pairing, sync, and what the person sees
 * and chooses. Every word and every screen comes from `@obsidockd/ui`, every control from Obsidian
 * through `@obsidockd/obsidian-host`.
 */
import type { AppState } from "@obsidockd/device-core";
import {
  addToObsidian,
  type HostOptions,
  ObsidianUi,
  type PanelHost,
  tapFor,
} from "@obsidockd/obsidian-host";
import {
  PHONE_ASSUMPTIONS,
  pathForEveryPlatform,
  type StopReason,
  webCryptoHasher,
  whyNotHere,
} from "@obsidockd/plugin-host";
import { PROTOCOL_VERSION_CURRENT, type VaultPath } from "@obsidockd/protocol";
import { pathProblem } from "@obsidockd/sync-rules";
import {
  type Action,
  type ActivityEvent,
  BACKUP_HELP,
  ClosingMoment,
  CONFLICT,
  type ConnectionTestFacts,
  type CoreStatus,
  confirmDialog,
  conflictDialog,
  conflictListView,
  conflictModel,
  connectionTestModel,
  connectionTestView,
  coreChoices,
  DEVICE,
  type DeviceFacts,
  deviceNameProblem,
  diffLines,
  disconnectModel,
  doneNotice,
  EARLY_VERSION,
  earlyVersionDialog,
  exactTime,
  FOLDERS,
  folderSuggest,
  foldLines,
  bytes as formatBytes,
  HISTORY,
  h,
  heldDeleteDialog,
  heldDeletePromptModel,
  historyModel,
  historyView,
  holdStatus,
  type ItemVm,
  itemKey,
  itemMenu,
  keepVersionModel,
  type NativeDialog,
  type NativeOpen,
  type NativeValues,
  NO_CLOSING,
  nativeSettings,
  needsYouModel,
  notHereModel,
  noticeModel,
  OTHER_SYNC,
  otherSyncDialog,
  otherSyncRow,
  ownDialog,
  PANEL_ACTIVITY,
  PANEL_SHORTCUTS,
  PANEL_VIEW,
  PAUSE,
  type PanelVm,
  panelModel,
  pauseRow,
  removeAllCopiesModel,
  removeCopyModel,
  renameDeviceDialog,
  restoreVersionModel,
  type SettingsVm,
  type SyncHold,
  safetySettings,
  settingsModel,
  shortcutsDialog,
  sizeLimitChoices,
  sizeLimitDialog,
  skipFolderDialog,
  skippableFolders,
  statusDialog,
  TEST_VAULT,
  testVaultDialog,
  testVaultRow,
  undoNotice,
  type VElement,
  WHY,
  withReasons,
} from "@obsidockd/ui";
import { ActivityBook } from "./activity-book.js";
import type { EventRefLike } from "./api.js";
import {
  type ConflictPair,
  conflictPairs,
  type LocalLook,
  type MadeHere,
  safety,
} from "./conflicts.js";
import { DeviceReads, type ReadProblem, type ServerHistory } from "./device-reads.js";
import { type DeviceRecord, DeviceRecords, PreferenceStore } from "./device-record.js";
import type { InterfaceEnvironment, PluginEnvironment } from "./environment.js";
import { FirstSyncStep } from "./first-sync.js";
import {
  folderFacts,
  inFolder,
  isSkippable,
  vaultFolders,
  withFolder,
  withoutFolder,
} from "./folders.js";
import {
  ConsentGate,
  type GateRefusal,
  GUARD_FILE,
  GUARD_LINE,
  type GuardRefusal,
  isGuardFile,
  type VaultGate,
  VaultGuard,
} from "./guard.js";
import { historyFacts, restoreOff } from "./history.js";
import { isoTime, LogBook } from "./log-book.js";
import { findOtherSync, type OtherSyncFinding, unanswered } from "./other-sync.js";
import { askServer, parseAddress } from "./pairing.js";
import { PairingFlow } from "./pairing-flow.js";
import { SyncRuntime, staysHere } from "./runtime.js";
import type { ServerWord } from "./watch.js";

export const APP_NAME = "ItSyncs";
export const PANEL_VIEW_TYPE: string = PANEL_VIEW.type;
const NOT_CONNECTED =
  'This vault is not connected to a server. Run the command "Connect to a server".';
const NOT_YET = "This version can't do that. Nothing was changed.";
const BUSY_TRIES = 5;
const BUSY_WAIT_MS = 2_000;
const HELD_PROMPT_EVERY_MS = 10 * 60 * 1000;

const STOPPED: Readonly<Record<Exclude<StopReason, "unloaded">, string>> = {
  "another-copy":
    "Another window syncs this vault, so this one does not. Your files are kept. Close one of the two.",
  "no-lock":
    "Sync can't run safely on this device, because it can't make sure that only one copy runs. Your files are kept.",
  "restarting-too-often":
    "Sync stopped after several problems in a row. Your files and unsent changes are kept. Start Obsidian again, and copy the details if it repeats.",
};

/**
 * What is shown for sync that says "syncing" and has nothing under way: never "syncing" for good.
 * With items that wait for the person it is those that are named, and else that this device could
 * not confirm that it is up to date. The counts are the core's own.
 */
export function stalledStatus(last: CoreStatus): CoreStatus {
  if (last.state !== "syncing") return last;
  const { blockedCount, heldCount, missingCount } = last.detail;
  const nextStep =
    blockedCount > 0
      ? "resolve-blocked-items"
      : heldCount > 0
        ? "review-held-items"
        : missingCount > 0
          ? "review-missing-items"
          : "check-server";
  return { state: "error", detail: { ...last.detail, lastErrorCode: "host-stalled", nextStep } };
}

export interface PluginAppOptions {
  readonly env: PluginEnvironment;
  readonly ui: InterfaceEnvironment;
  /**
   * True in a release build: no note marks the vault, and the person's own consent opens it, asked
   * once (specs/005-plugin-safety, part 5). Absent or false: the plugin works in a test vault only.
   */
  readonly release?: boolean;
  /** What the note of the test vault said when the plugin loaded: null when the vault is one. */
  readonly refusal?: GuardRefusal | null;
}

/** What a person may always do, also while the vault is closed to the plugin. */
const ALWAYS_OPEN: readonly string[] = [
  "close",
  "close-notice",
  "open-panel",
  "open-settings",
  "about-status",
  "copy-details",
  "show-shortcuts",
  "toggle-shortcuts",
  "set-closing",
  "next-row",
  "previous-row",
  "about-test-vault",
  "copy-test-vault-note",
  "about-early-version",
  "early-version-backup",
  "accept-early-version",
  "open-backup-help",
];

export class PluginApp {
  readonly env: PluginEnvironment;
  readonly log: LogBook;
  readonly activity: ActivityBook;
  readonly records: DeviceRecords;
  readonly preferences: PreferenceStore;
  readonly guard: VaultGate;
  readonly release: boolean;
  readonly #ui: InterfaceEnvironment;
  readonly #options: HostOptions;
  readonly #native: ObsidianUi;
  readonly #shown: ReturnType<typeof addToObsidian>;
  readonly #closing = new ClosingMoment();
  readonly #pairing: PairingFlow;
  #record: DeviceRecord | null;
  #runtime: SyncRuntime | null = null;
  #stopping: Promise<void> = Promise.resolve();
  #stopped: StopReason | null = null;
  #dialog: NativeOpen | null = null;
  #moves = NO_CLOSING;
  #shownLines = PANEL_ACTIVITY;
  #drawn = false;
  #ended = false;
  #test: ConnectionTestFacts | null = null;
  #heldPrompt = Number.NEGATIVE_INFINITY;
  #conflictPairs: ConflictPair[] = [];
  /** The history shown now, with the pages read so far. */
  #history: {
    readonly head: ServerHistory;
    readonly pages: ServerHistory["versions"][];
    readonly serverHash: string | null;
  } | null = null;
  #historyOpen = false;
  /** The original of the two versions shown now. */
  #comparing: string | null = null;
  #settings: unknown = null;
  readonly #watches: EventRefLike[] = [];
  readonly #droppedWhilePaused = new Set<string>();
  /** Why the note of the test vault does not open the vault, or null when it does. */
  #guardWhy: GuardRefusal | null;
  /** The answer the plugin's entry read, used once at the start instead of a second read. */
  #firstAnswer: boolean;
  /** The signs of another sync tool, as the last look found them. */
  #otherSync: readonly OtherSyncFinding[] = [];
  #otherSyncUnderstood = false;
  /** The signs the person was told of in a notice, so one set is told once. */
  #otherSyncTold = "";
  #hasBackup = false;

  constructor({ env, ui, release, refusal }: PluginAppOptions) {
    this.env = env;
    this.#ui = ui;
    this.release = release === true;
    this.#guardWhy = this.release ? null : (refusal ?? null);
    this.#firstAnswer = !this.release && refusal !== undefined;
    const book = {
      storage: env.storage,
      nowMs: () => env.nowMs(),
      later: (run: () => void, delayMs: number) => env.setTimer(run, delayMs),
    };
    this.log = new LogBook(book);
    this.activity = new ActivityBook(book);
    this.records = new DeviceRecords(env.storage);
    this.preferences = new PreferenceStore(env.storage);
    this.#record = this.records.load();
    this.guard = this.release
      ? new ConsentGate(() => this.preferences.get().earlyVersionAcceptedMs !== null)
      : new VaultGuard({
          adapter: env.vault.adapter,
          nowMs: () => env.monotonicMs(),
          refused: (why) => {
            if (this.#runtime !== null) this.#gateClosed(why);
          },
        });
    this.#options = {
      api: ui.api,
      app: ui.plugin.app,
      doc: ui.doc,
      frame: (run) => ui.frame(run),
      ...(ui.onResize === undefined ? {} : { onResize: ui.onResize }),
      onAction: (action, values) => this.act(action, values),
    };
    this.#native = new ObsidianUi(this.#options);
    const panel: PanelHost = {
      options: this.#options,
      ui: this.#native,
      panel: () => this.panel(),
      shortcutsOn: () => this.preferences.get().singleKeys,
      rows: (view) => ui.rows(view),
      focused: () => ui.focused(),
      onRowMenu: (view) => ui.onRowMenu(view, (key, event) => this.#rowMenu(key, event)),
    };
    this.#shown = addToObsidian(ui.plugin, panel);
    this.#pairing = new PairingFlow({
      env,
      appName: APP_NAME,
      guard: this.guard,
      release: this.release,
      ...(ui.scanQr === undefined
        ? {}
        : { scanQr: () => ui.scanQr?.() ?? Promise.resolve({ kind: "unavailable" as const }) }),
      firstSync: (record, changed) => this.#firstSync(record, changed),
      syncBeside: (found) => this.#syncBeside(found),
      log: this.log,
      records: this.records,
      preferences: this.preferences,
      show: (dialog) => this.#show(dialog),
      hide: () => this.#hide(),
      paired: (record) => {
        this.#record = record;
        // What ran for an earlier pairing ends. Its device is another one.
        if (this.#runtime !== null && this.#runtime.record.storeId !== record.storeId) {
          void this.#end();
        }
        this.#draw();
      },
      begin: (record) => this.#begin(record),
    });
    this.log.write("plugin-loaded");
    this.#draw();
  }

  get record(): DeviceRecord | null {
    return this.#record;
  }

  get runtime(): SyncRuntime | null {
    return this.#runtime;
  }

  /** The layout is ready, so Obsidian's own listing of the vault is complete. */
  async layoutReady(): Promise<void> {
    if (!this.release) this.#watchGuard();
    const hold = this.hold();
    if (hold?.kind === "test-vault-note") {
      // The entry read the note already. It is said once, with the one button that explains it.
      this.log.write("guard-refused");
      this.#native.notice(TEST_VAULT.notice(hold));
      return;
    }
    if (hold?.kind === "early-version") {
      this.#show(earlyVersionDialog(APP_NAME, this.#hasBackup));
      return;
    }
    await this.#resume();
  }

  /**
   * The one reason sync does not run that is the person's or the plugin's own, or null. The server's
   * and the core's reasons are in the status itself.
   */
  hold(): SyncHold | null {
    if (this.#guardWhy !== null) {
      return { kind: "test-vault-note", why: this.#guardWhy, note: GUARD_FILE, line: GUARD_LINE };
    }
    const preferences = this.preferences.get();
    if (this.release && preferences.earlyVersionAcceptedMs === null) {
      return { kind: "early-version", appName: APP_NAME };
    }
    const record = this.#record;
    if (record === null) return null;
    if (!record.consent) return { kind: "first-sync" };
    if (preferences.paused) return { kind: "paused" };
    const open = unanswered(this.#otherSync, preferences.otherSyncAccepted);
    if (open.length > 0 && this.#runtime === null) {
      return { kind: "other-sync", tools: open.map((each) => each.name) };
    }
    return null;
  }

  /** The note that marks the vault came, changed or went: the vault is asked at once. */
  #watchGuard(): void {
    const { vault } = this.env;
    const ask = (path: string): void => {
      if (isGuardFile(path)) void this.#guardChanged();
    };
    this.#watches.push(
      vault.on("create", (file) => ask(file.path)),
      vault.on("modify", (file) => ask(file.path)),
      vault.on("delete", (file) => ask(file.path)),
      vault.on("rename", (file, oldPath) => {
        ask(oldPath);
        ask(file.path);
      }),
    );
  }

  /** Sync ends when the note no longer opens the vault, and starts by itself when it does again. */
  async #guardChanged(): Promise<void> {
    this.guard.expire();
    const answer = await this.guard.check();
    if (this.#ended) return;
    if (!answer.ok) {
      this.#gateClosed(answer.why);
      return;
    }
    if (this.#guardWhy === null) return;
    this.#guardWhy = null;
    this.log.write("guard-opened");
    if (this.#dialog !== null) this.#hide();
    this.#native.notice(doneNotice(TEST_VAULT.back));
    this.#draw();
    await this.#resume();
  }

  /** Everything ends now. Resolves when nothing can touch the vault any more. */
  async unload(): Promise<void> {
    this.#ended = true;
    for (const watch of this.#watches) this.env.vault.offref(watch);
    this.log.write("plugin-unloaded");
    this.log.save();
    this.activity.save();
    await this.#end();
    this.log.save();
  }

  appState(state: AppState): void {
    this.#runtime?.appState(state);
  }

  /** The person opened a pairing link. It opens the second step, where the address is shown. */
  async link(params: Readonly<Record<string, string>>): Promise<void> {
    if (this.#runtime !== null) {
      this.#say(
        "This vault is already connected to a server. To connect it to another one, disconnect this device first.",
      );
      return;
    }
    if (!(await this.#gateOpen())) {
      const hold = this.hold();
      if (hold?.kind === "test-vault-note") this.#show(testVaultDialog(hold, APP_NAME));
      return;
    }
    if (!(await this.#pairing.openLink(params)))
      this.#say("This link can't connect a device. Make a new code on the admin page.");
  }

  settings(container: unknown): void {
    this.#settings = container;
    this.#native.settings(container, nativeSettings(this.settingsVm()));
  }

  /** The settings: the status as it is held, the pause, and what was found of other sync tools. */
  settingsVm(): SettingsVm {
    const facts = this.facts();
    const hold = this.hold();
    const vm = settingsModel(facts);
    const status = holdStatus(vm.status, hold);
    if (hold?.kind === "test-vault-note") {
      // Nothing can be set while the vault is closed to the plugin.
      return { ...vm, status, rows: [testVaultRow(hold)], folders: [], advanced: [] };
    }
    if (hold?.kind === "early-version")
      return { ...vm, status, rows: [], folders: [], advanced: [] };
    if (!facts.connected) return { ...vm, status };
    const preferences = this.preferences.get();
    const answered = unanswered(this.#otherSync, preferences.otherSyncAccepted).length === 0;
    return safetySettings(vm, {
      status,
      rows: [pauseRow(preferences.paused), otherSyncRow(this.#otherSync, answered)],
    });
  }

  settingsHidden(): void {
    this.#settings = null;
  }

  // What is shown.

  facts(): DeviceFacts {
    const record = this.#record;
    const runtime = this.#runtime;
    const { env } = this;
    const preferences = this.preferences.get();
    const lists = runtime?.lists.lists();
    const skipped = preferences.skippedFolders;
    const address = record === null ? null : parseAddress(record.address);
    const serverName = address?.ok === true ? address.shown : null;
    return {
      clock: {
        nowMs: env.nowMs(),
        offsetMinutes: env.offsetMinutes(),
        ...(env.locale === undefined ? {} : { locale: env.locale() }),
      },
      connected: record?.consent === true,
      status: this.#status(),
      blocked: lists?.blocked ?? [],
      held: lists?.held ?? [],
      missing: lists?.missing ?? [],
      exclusions: lists?.exclusions ?? [],
      host: {
        appName: APP_NAME,
        platform: env.phone ? "mobile" : "desktop",
        serverName,
        vaultName: record?.vault ?? null,
        deviceName: record?.deviceName ?? null,
        connectedAtMs: record?.pairedAtMs ?? null,
        softwareVersion: env.pluginVersion,
        protocolVersion: PROTOCOL_VERSION_CURRENT,
        lastCheckedMs: runtime?.network.lastCheckedMs ?? null,
        fullCheck:
          runtime === null || runtime.network.fullCheck === null
            ? null
            : {
                reason: record?.firstSyncDone === true ? "unknown" : "first-sync",
                done: null,
                total: runtime.network.fullCheck.total,
              },
        transfer: null,
        pauseReason: null,
        serverSays: runtime?.network.turnedDown ?? null,
        diskFull: runtime?.diskFull ?? null,
        sizeLimitBytes: runtime?.sizeLimit ?? null,
        skippedFolders: skipped,
        folders:
          skipped.length === 0
            ? {}
            : folderFacts(
                skipped,
                [...vaultFolders(env.vault), ...(runtime?.lists.knownFolders() ?? [])],
                lists?.exclusions ?? [],
                runtime?.lists.unsentPaths() ?? [],
              ),
        showStatusBar: true,
        closingAnimation: preferences.closingAnimation,
        dismissed: preferences.dismissed,
        extras: {},
      },
    };
  }

  panel(): PanelVm {
    const facts = this.facts();
    const vm = panelModel(facts, this.activity.events(), this.#moves, this.#shownLines);
    const reasons = this.#reasons(facts);
    return {
      ...vm,
      status: holdStatus(vm.status, this.hold()),
      groups: vm.groups.map((group) => withReasons(group, reasons)),
    };
  }

  /** Why a name is not held here or not accepted, by the item's key (specs/005, S2 and S4). */
  #reasons(facts: DeviceFacts): Map<string, string> {
    const out = new Map<string, string>();
    const place = { platform: this.env.platform, root: this.env.vaultFolder ?? null };
    for (const item of facts.exclusions) {
      if (item.kind !== "quarantine") continue;
      const why = whyNotHere(item.path, place);
      if (why === null) continue;
      const key = itemKey({ list: "exclusion", item });
      out.set(key, WHY.renameElsewhere(why.because, pathForEveryPlatform(item.path)));
    }
    for (const item of facts.blocked) {
      const because =
        item.reason === "path-rejected"
          ? (pathProblem(item.path)?.because ?? null)
          : item.reason === "not-representable"
            ? (whyNotHere(item.path, place)?.because ?? null)
            : null;
      if (because === null) continue;
      const key = itemKey({ list: "blocked", item });
      out.set(key, WHY.renameHere(because, pathForEveryPlatform(item.path)));
    }
    return out;
  }

  #status(): CoreStatus | null {
    const last = this.#runtime?.status ?? null;
    if (this.#stopped === null || this.#stopped === "unloaded") {
      return last !== null && this.#runtime?.stalled === true ? stalledStatus(last) : last;
    }
    const none = 0 as CoreStatus["detail"]["queueLength"];
    return {
      state: "error",
      detail: {
        queueLength: last?.detail.queueLength ?? none,
        blockedCount: last?.detail.blockedCount ?? none,
        heldCount: last?.detail.heldCount ?? none,
        missingCount: last?.detail.missingCount ?? none,
        lastErrorCode: `host-${this.#stopped}`,
        nextStep: "report-problem",
      },
    };
  }

  /** Draws once for all that changed in this frame. */
  #draw(): void {
    if (this.#drawn || this.#ended) return;
    this.#drawn = true;
    this.#ui.frame(() => {
      this.#drawn = false;
      if (this.#ended) return;
      const facts = this.facts();
      this.#moves = this.#closing.see(facts, {
        nowMs: this.env.nowMs(),
        typing: this.#ui.typing(),
        lessMotion: this.#ui.lessMotion(),
      });
      tapFor(this.#moves, this.#ui.haptics);
      const panel = this.panel();
      this.#shown.status(panel.status, APP_NAME);
      // The switch stands beside the status once there is a sync to pause.
      this.#shown.pause(facts.connected ? this.preferences.get().paused : null);
      for (const view of this.#ui.panels()) view.refresh?.();
      if (this.#settings !== null) this.settings(this.#settings);
    });
  }

  #show(dialog: NativeDialog): void {
    this.#historyOpen = dialog.id === "history";
    if (this.#dialog === null) this.#dialog = this.#native.dialog(dialog);
    else this.#dialog.update(dialog);
  }

  #hide(): void {
    this.#historyOpen = false;
    const open = this.#dialog;
    this.#dialog = null;
    open?.close();
  }

  #say(text: string, stays = false): void {
    this.#native.notice({
      tone: "info",
      icon: "info",
      title: null,
      text,
      button: null,
      secondsShown: stays ? null : 8,
    });
  }

  #rowMenu(key: string, event: unknown): void {
    const facts = this.facts();
    const groups = [needsYouModel(facts), notHereModel(facts)];
    const items = groups.flatMap((group): readonly ItemVm[] => group?.items ?? []);
    const item = items.find((each) => each.key === key);
    if (item !== undefined && item.buttons.length > 0) this.#native.menu(itemMenu(item), event);
  }

  // Sync.

  /** A plugin that was just loaded again may still meet its earlier self, which ends by itself. */
  async #begin(record: DeviceRecord): Promise<void> {
    if (this.preferences.get().paused || !(await this.#otherSyncAnswered())) {
      this.#draw();
      return;
    }
    for (let tries = 1; ; tries++) {
      const why = await this.#beginOnce(record, tries === BUSY_TRIES);
      if (why !== "another-copy" || tries === BUSY_TRIES || this.#ended) return;
      await new Promise<void>((resolve) => {
        this.env.setTimer(resolve, BUSY_WAIT_MS);
      });
      if (this.#ended || this.#record?.storeId !== record.storeId) return;
    }
  }

  async #beginOnce(record: DeviceRecord, last: boolean): Promise<StopReason | null> {
    if (this.#runtime !== null || this.#ended) return null;
    if (!(await this.#gateOpen())) return null;
    // A runtime that ended may still have a change in flight.
    await this.#stopping;
    if (this.#runtime !== null || this.#ended) return null;
    this.#stopped = null;
    const runtime: SyncRuntime = new SyncRuntime({
      env: this.env,
      record,
      guard: this.guard,
      testVault: !this.release,
      log: this.log,
      skipped: () => this.preferences.get().skippedFolders,
      ...(this.preferences.get().sizeLimit === null
        ? {}
        : { sizeLimit: this.preferences.get().sizeLimit?.bytes ?? null }),
      events: {
        changed: () => this.#draw(),
        status: (status) => this.#statusChanged(status),
        coreSaid: (code, path, file, reason) => this.#note({ code, path, file, reason }),
        serverSaid: (word) => this.#serverSaid(word),
        withheld: (path, reason) => this.#note({ code: `file-${reason}`, path }),
        recovered: (path) => this.#note({ code: "file-recovered", path }),
        tooLargeForServer: () =>
          this.#say(
            "The server does not accept a change of this size. The change is kept on this device. Ask the server's owner to raise the limit.",
          ),
        choiceAsked: () => this.#draw(),
        stopped: (reason) => {
          if (this.#runtime !== runtime || (reason === "another-copy" && !last)) return;
          this.#stopped = reason;
          if (reason !== "unloaded") {
            this.log.write("sync-stopped");
            this.#say(STOPPED[reason], true);
          }
          this.#draw();
        },
      },
    });
    this.#runtime = runtime;
    this.#draw();
    const why = await runtime.start();
    if (why === "another-copy" && !last && this.#runtime === runtime) {
      this.#runtime = null;
      return why;
    }
    if (why === null && this.#runtime === runtime && this.#droppedWhilePaused.size > 0) {
      const skipped = this.preferences.get().skippedFolders;
      for (const folder of this.#droppedWhilePaused) {
        if (skipped.includes(folder)) {
          runtime.choose({
            item: "excluded-folder",
            folder: folder as VaultPath,
            choice: "drop-unsent",
          });
        }
      }
      this.#droppedWhilePaused.clear();
    }
    return why;
  }

  async #end(): Promise<void> {
    const runtime = this.#runtime;
    this.#runtime = null;
    if (runtime !== null) {
      const before = this.#stopping;
      this.#stopping = before.then(() => runtime.stop()).catch(() => undefined);
    }
    await this.#stopping;
  }

  /** Sync starts, when nothing of the person's holds it: the one way it starts by itself. */
  async #resume(): Promise<void> {
    const record = this.#record;
    if (record?.consent !== true || this.#ended || this.hold()?.kind === "early-version") return;
    await this.#begin(record);
  }

  /** Asks the gate in front of the vault. A closed one is said, and false is the answer. */
  async #gateOpen(): Promise<boolean> {
    if (this.#firstAnswer) {
      // The plugin's entry read the note a moment ago: no second read for the same answer.
      this.#firstAnswer = false;
      if (this.#guardWhy !== null) return false;
    }
    const answer = await this.guard.check();
    if (answer.ok) {
      this.#guardWhy = null;
      return true;
    }
    this.#gateClosed(answer.why);
    return false;
  }

  /**
   * The vault is closed to the plugin: sync ends at once, and it is said once, with one button that
   * explains what to do (specs/005, S20). A release build asks for the person's consent instead.
   */
  #gateClosed(why: GateRefusal): void {
    if (this.#ended) return;
    if (why === "no-consent") {
      this.#show(earlyVersionDialog(APP_NAME, this.#hasBackup));
      this.#draw();
      return;
    }
    const told = this.#guardWhy !== null;
    this.#guardWhy = why;
    void this.#end();
    this.#draw();
    if (told) return;
    this.log.write("guard-refused");
    const hold = this.hold();
    if (hold?.kind === "test-vault-note") this.#native.notice(TEST_VAULT.notice(hold));
  }

  // Another sync tool on the same vault.

  async #findOtherSync(): Promise<readonly OtherSyncFinding[]> {
    const { env } = this;
    this.#otherSync = await findOtherSync({
      vaultFolder: env.vaultFolder ?? null,
      settingsFolder: env.settingsFolder ?? null,
      adapter: env.vault.adapter,
    });
    return this.#otherSync;
  }

  /**
   * Looks for another sync tool, as before every start of sync. True when nothing new was found.
   * Otherwise sync stays off, the status says so, and one notice opens the question (S8).
   */
  async #otherSyncAnswered(): Promise<boolean> {
    const found = await this.#findOtherSync();
    const open = unanswered(found, this.preferences.get().otherSyncAccepted);
    if (open.length === 0) return true;
    const ids = open.map((each) => each.id).join(" ");
    this.log.write("other-sync-found", { signs: open.length });
    if (ids !== this.#otherSyncTold && !this.#ended) {
      this.#otherSyncTold = ids;
      this.#native.notice(OTHER_SYNC.notice(open.map((each) => each.name)));
    }
    return false;
  }

  #reviewOtherSync(): void {
    const open = unanswered(this.#otherSync, this.preferences.get().otherSyncAccepted);
    if (this.#otherSync.length === 0) {
      this.#say("No other sync tool was found on this vault at the last look.");
      return;
    }
    this.#show(
      otherSyncDialog(this.#otherSync, {
        understood: this.#otherSyncUnderstood,
        accepted: open.length === 0,
      }),
    );
  }

  /** The person's own choice, kept for these signs. A new sign asks again. */
  #syncBeside(found: readonly OtherSyncFinding[]): boolean {
    this.#otherSync = found;
    const before = this.preferences.get().otherSyncAccepted;
    const next = [...new Set([...before, ...found.map((each) => each.id)])];
    if (next.length === before.length) return true;
    try {
      this.preferences.setKept({ otherSyncAccepted: next });
    } catch {
      this.#say(PAUSE.notKept);
      return false;
    }
    this.log.write("other-sync-accepted", { signs: found.length });
    return true;
  }

  // Pause and resume.

  /**
   * Pausing ends the run of sync as closing Obsidian does, and resuming starts it as a start does: what
   * changed meanwhile, here or on the server, is found then. The choice is kept first (S15 to S17).
   */
  async #setPaused(paused: boolean): Promise<void> {
    if (this.#record?.consent !== true) {
      this.#say(PAUSE.notConnected);
      return;
    }
    if (this.preferences.get().paused === paused) return;
    try {
      this.preferences.setKept({ paused });
    } catch {
      this.#say(PAUSE.notKept);
      return;
    }
    this.log.write(paused ? "paused" : "resumed");
    this.#draw();
    if (paused) {
      this.#native.notice(PAUSE.paused());
      await this.#end();
      this.#stopped = null;
    } else {
      this.#native.notice(doneNotice(PAUSE.resumed));
      await this.#resume();
    }
    this.#draw();
  }

  // The first sync, before it starts.

  #firstSync(record: DeviceRecord, changed: () => void): FirstSyncStep {
    const { env } = this;
    const reads = new DeviceReads(env.request, record);
    const address = parseAddress(record.address);
    const hasher = webCryptoHasher((algorithm, bytes) => env.digest(algorithm, bytes));
    const ceiling = this.#ceiling();
    const chosen = this.preferences.get().sizeLimit;
    const place = { platform: env.platform, root: env.vaultFolder ?? null };
    return new FirstSyncStep(
      {
        localFiles: () =>
          env.vault
            .getFiles()
            .filter((file) => !staysHere(file.path as VaultPath, env.settingsFolder, !this.release))
            .map((file) => ({ path: file.path, size: file.stat.size })),
        serverFiles: (seen) => reads.files(seen),
        hashOf: async (path) => {
          const file = env.vault.getFileByPath(path);
          if (file === null) return null;
          try {
            await this.guard.fresh();
            return await hasher.hash(new Uint8Array(await env.vault.readBinary(file)));
          } catch {
            return null;
          }
        },
        ceiling,
        limit:
          chosen === null || chosen.bytes === null
            ? ceiling
            : ceiling === null
              ? chosen.bytes
              : Math.min(chosen.bytes, ceiling),
        skipped: (path) =>
          this.preferences.get().skippedFolders.some((folder) => inFolder(folder, path)),
        cannotHold: (path) => whyNotHere(path, place) !== null,
        pause: () =>
          new Promise<void>((resolve) => {
            env.setTimer(resolve, 0);
          }),
        nowMs: () => env.monotonicMs(),
        otherSync: () => this.#findOtherSync(),
        serverName: address.ok ? address.shown : null,
        vaultName: record.vault,
      },
      changed,
    );
  }

  #statusChanged(status: CoreStatus): void {
    const record = this.#record;
    if (status.state === "synced" && record !== null && !record.firstSyncDone) {
      const chunkSize = this.#runtime?.network.capabilities?.chunkSize ?? record.chunkSize;
      this.#record = { ...record, firstSyncDone: true, chunkSize };
      this.records.save(this.#record);
      this.#pairing.firstSyncDone(
        this.activity
          .events()
          .filter((e) => e.code === "conflict-copy" && e.atMs >= record.pairedAtMs).length,
      );
    }
    this.#draw();
  }

  #note(event: Pick<ActivityEvent, "code"> & Partial<ActivityEvent>, text?: string): void {
    const added = this.activity.add(event);
    if (text !== undefined) this.#say(text, true);
    else {
      const notice = noticeModel(added);
      if (notice !== null) this.#native.notice(notice);
    }
    this.#draw();
  }

  #serverSaid(word: ServerWord): void {
    const added = this.activity.add(word);
    if (word.code === "merged") {
      this.#native.notice({
        tone: "info",
        icon: "git-merge",
        title: "Auto-merged",
        text: `Two versions of ${word.path === null ? "a file" : `"${word.path}"`} were combined.`,
        button: {
          label: "See what was merged",
          action: { kind: "see-merge", target: word.path ?? "" },
          style: "plain",
          off: null,
        },
        secondsShown: null,
      });
    } else if (word.code === "delete-held") {
      // A burst of deletes is one prompt.
      if (this.env.nowMs() - this.#heldPrompt >= HELD_PROMPT_EVERY_MS) {
        this.#heldPrompt = this.env.nowMs();
        this.env.setTimer(() => {
          const prompt = heldDeletePromptModel(this.facts().missing);
          if (prompt !== null && this.#dialog === null && !this.#ended) {
            this.#show(heldDeleteDialog(prompt));
          }
        }, 1_000);
      }
    } else {
      const notice = noticeModel(added);
      if (notice !== null) this.#native.notice(notice);
    }
    this.#draw();
  }

  // What the person asks for.

  act(action: Action, values: NativeValues = {}): void {
    if (this.#ended) return;
    // While the vault is closed to the plugin, every other action explains why instead.
    const closed = this.hold();
    if (
      (closed?.kind === "test-vault-note" || closed?.kind === "early-version") &&
      !ALWAYS_OPEN.includes(action.kind)
    ) {
      this.#pairing.act({ kind: "pair-cancel" }, {});
      this.#show(
        closed.kind === "test-vault-note"
          ? testVaultDialog(closed, APP_NAME)
          : earlyVersionDialog(APP_NAME, this.#hasBackup),
      );
      return;
    }
    if (this.#pairing.act(action, values)) return;
    const target = action.target ?? "";
    switch (action.kind) {
      case "open-panel":
        this.#hide();
        void this.#ui.openPanel();
        return;
      case "pause-sync":
        this.#hide();
        void this.#setPaused(true);
        return;
      case "resume-sync":
        void this.#setPaused(false);
        return;
      case "toggle-pause":
        void this.#setPaused(!this.preferences.get().paused);
        return;
      case "review-other-sync":
        this.#reviewOtherSync();
        return;
      case "other-sync-understand":
        this.#otherSyncUnderstood = !this.#otherSyncUnderstood;
        this.#reviewOtherSync();
        return;
      case "accept-other-sync":
        if (!this.#otherSyncUnderstood) return;
        this.#hide();
        this.#otherSyncUnderstood = false;
        if (this.#syncBeside(this.#otherSync)) void this.#resume();
        this.#draw();
        return;
      case "about-test-vault":
        if (closed?.kind === "test-vault-note") this.#show(testVaultDialog(closed, APP_NAME));
        return;
      case "copy-test-vault-note":
        void this.env.copy(`${GUARD_FILE}\n${GUARD_LINE}`).then(
          () => this.#native.notice(doneNotice(TEST_VAULT.copied)),
          () => this.#say("The text could not be copied."),
        );
        return;
      case "about-early-version":
        if (closed?.kind === "early-version") {
          this.#show(earlyVersionDialog(APP_NAME, this.#hasBackup));
        }
        return;
      case "early-version-backup":
        this.#hasBackup = !this.#hasBackup;
        if (closed?.kind === "early-version") {
          this.#show(earlyVersionDialog(APP_NAME, this.#hasBackup));
        }
        return;
      case "accept-early-version":
        this.#acceptEarlyVersion();
        return;
      case "open-backup-help":
        this.#ui.openAddress(BACKUP_HELP);
        return;
      case "sync-now":
        if (closed?.kind === "paused") this.#native.notice(PAUSE.syncNow());
        else if (closed?.kind === "other-sync") this.#reviewOtherSync();
        else if (this.#runtime !== null && this.#stopped === null) this.#runtime.syncNow();
        else if (this.#record?.consent === true) void this.#restart(this.#record);
        else this.#say(NOT_CONNECTED);
        return;
      case "connect":
        void this.#connect();
        return;
      case "copy-details":
        void this.copyDetails();
        return;
      case "open-file":
      case "rename-file":
        void this.#openFile(target);
        return;
      case "ask-remove-copy":
        this.#show(confirmDialog(removeCopyModel(target)));
        return;
      case "ask-remove-all-copies":
        this.#show(confirmDialog(removeAllCopiesModel(this.facts().held.length)));
        return;
      case "ask-disconnect":
        this.#show(confirmDialog(disconnectModel(this.facts())));
        return;
      case "disconnect":
        this.#hide();
        void this.disconnect();
        return;
      case "compare":
        void this.#compare(target);
        return;
      case "see-merge":
        this.#seeMerge(target);
        return;
      case "dismiss":
        this.#dismiss(target);
        return;
      case "keep-both":
        this.#hide();
        this.#dismissAbout(target);
        return;
      case "open-both":
        this.#hide();
        void this.#openBoth(target);
        return;
      case "next-conflict":
      case "previous-conflict": {
        const pairs = this.#conflictPairs;
        const at = pairs.findIndex((each) => each.path === this.#comparing);
        const step = action.kind === "next-conflict" ? 1 : -1;
        const next = pairs[(at + step + pairs.length) % Math.max(1, pairs.length)];
        if (next !== undefined) void this.#compare(next.copyPath);
        return;
      }
      case "rename-device":
        if (this.#record !== null) {
          this.#show(renameDeviceDialog(this.#record.deviceName, null));
        }
        return;
      case "save-device-name":
        void this.#saveDeviceName(values.deviceName ?? "");
        return;
      case "set-size-limit":
        this.#setSizeLimit(target);
        return;
      case "open-history":
        void this.#openHistory(target === "" ? this.#ui.activePath() : target);
        return;
      case "view-version":
      case "compare-version":
        void this.#lookAtVersion(target, action.kind === "compare-version");
        return;
      case "ask-restore-version": {
        const version = this.#history?.pages.flat().find((v) => v.revision === target);
        const path = this.#history?.head.path;
        if (version === undefined || path === undefined) return;
        const when = version.atMs === null ? null : exactTime(version.atMs, this.facts().clock);
        this.#show(confirmDialog(restoreVersionModel(path, when, target)));
        return;
      }
      case "restore-version":
        void this.#restoreVersion(target);
        return;
      case "show-conflicts":
        void this.#showConflicts();
        return;
      case "use-this-device":
      case "use-server": {
        const pair = this.#conflictPairs.find((each) => each.path === target);
        if (pair === undefined) return;
        const which = action.kind === "use-server" ? "server" : "copy";
        this.#show(
          confirmDialog(keepVersionModel(which, pair.path, pair.copyPath, pair.copyMadeHere)),
        );
        return;
      }
      case "keep-copy-version":
      case "keep-server-version":
        void this.#keepVersion(action.kind === "keep-server-version" ? "server" : "copy", target);
        return;
      case "about-status":
        this.#show(statusDialog(this.panel().status));
        return;
      case "open-settings":
        this.#ui.openSettings();
        return;
      case "test-connection":
        void this.testConnection();
        return;
      case "show-shortcuts":
        this.#show(shortcutsDialog(PANEL_SHORTCUTS, this.preferences.get().singleKeys));
        return;
      case "toggle-shortcuts":
        this.preferences.set({ singleKeys: !this.preferences.get().singleKeys });
        return;
      case "set-closing":
        this.preferences.set({ closingAnimation: !this.preferences.get().closingAnimation });
        this.#draw();
        return;
      case "load-more":
        if (this.#historyOpen && this.#history !== null) {
          void this.#moreHistory();
          return;
        }
        this.#shownLines += PANEL_ACTIVITY;
        this.#draw();
        return;
      case "close":
        this.#hide();
        return;
      case "close-notice":
        return;
      case "update-plugin":
        this.#say(
          "Install the newest version of the plugin, in the same way you installed this one. Your files and unsent changes are kept.",
        );
        return;
      case "open-server-page":
        this.#openServerPage();
        return;
      case "add-folder":
        this.#addFolder(target);
        return;
      case "skip-folder":
        this.#hide();
        this.#setFolders(withFolder(this.preferences.get().skippedFolders, target), target, true);
        return;
      case "skip-folder-unsent":
        this.#hide();
        this.#setFolders(
          withFolder(this.preferences.get().skippedFolders, target),
          target,
          true,
          true,
        );
        return;
      case "remove-folder":
        this.#setFolders(
          withoutFolder(this.preferences.get().skippedFolders, target),
          target,
          false,
        );
        return;
      case "choose-folders":
        // Before the first sync the dialog stays, and a folder is chosen over it.
        if (this.#dialog !== null) this.#addFolder("");
        else this.#ui.openSettings();
        return;
      default:
        this.#choose(action);
    }
  }

  #choose(action: Action): void {
    const choices = coreChoices(action, this.facts());
    if (choices.length === 0) {
      this.#say(NOT_YET);
      return;
    }
    this.#hide();
    const runtime = this.#runtime;
    const taken = choices.map((choice) => runtime?.choose(choice as never) === true);
    if (taken.includes(false))
      this.#say("Sync is not running, so nothing was done. Choose again when it runs.");
  }

  // Skipped folders.

  #skippable(folder: string): boolean {
    return isSkippable(folder, this.env.settingsFolder);
  }

  /** Without a folder, the person chooses one. A folder with changes not sent yet is asked about. */
  #addFolder(folder: string): void {
    const skipped = this.preferences.get().skippedFolders;
    if (folder === "") {
      const known = [
        ...vaultFolders(this.env.vault),
        ...(this.#runtime?.lists.knownFolders() ?? []),
      ];
      // A folder that is not listed can be typed: before the first sync, none is known here.
      this.#native.suggest(
        folderSuggest(skippableFolders(known, skipped).filter((each) => this.#skippable(each))),
      );
      return;
    }
    if (!this.#skippable(folder)) {
      this.#say(FOLDERS.notSkippable);
      return;
    }
    const unsent = this.#runtime?.lists.unsentPaths() ?? [];
    const waiting = folderFacts([folder], [], [], unsent)[folder]?.unsent ?? 0;
    if (waiting > 0) this.#show(skipFolderDialog(folder, waiting));
    else this.#setFolders(withFolder(skipped, folder), folder, true, this.#runtime === null);
  }

  /**
   * The rule is kept before the core is told, so its next read finds it. A rule that could not be
   * kept is not told to the core at all: the core goes on with the rule it has.
   */
  #setFolders(
    next: readonly string[],
    folder: string,
    skipping: boolean,
    dropUnsent = false,
  ): void {
    const before = this.preferences.get().skippedFolders;
    if (next.length === before.length && next.every((each, i) => each === before[i])) return;
    try {
      this.preferences.setKept({ skippedFolders: next });
    } catch {
      this.log.write("rules-not-kept");
      this.#say("The change could not be kept on this device, so nothing changed.");
      return;
    }
    this.log.write("rules-changed", { skipped: next.length });
    if (skipping && dropUnsent) {
      if (this.#runtime !== null) {
        this.#runtime.choose({
          item: "excluded-folder",
          folder: folder as VaultPath,
          choice: "drop-unsent",
        });
      } else {
        this.#droppedWhilePaused.add(folder);
      }
    } else if (!skipping) {
      this.#droppedWhilePaused.delete(folder);
    }
    this.#runtime?.rulesChanged();
    this.#pairing.rulesChanged();
    this.#native.notice(
      skipping
        ? undoNotice(FOLDERS.skipped(folder), { kind: "remove-folder", target: folder })
        : undoNotice(FOLDERS.included(folder), { kind: "add-folder", target: folder }),
    );
    this.#draw();
  }

  async #restart(record: DeviceRecord): Promise<void> {
    await this.#end();
    await this.#begin(record);
  }

  /** Kept for this vault, so it is asked once (specs/005, S21). */
  #acceptEarlyVersion(): void {
    if (!this.release || !this.#hasBackup) return;
    try {
      this.preferences.setKept({ earlyVersionAcceptedMs: this.env.nowMs() });
    } catch {
      this.#say(PAUSE.notKept);
      return;
    }
    this.log.write("early-version-accepted");
    this.#hide();
    this.#native.notice(doneNotice(EARLY_VERSION.accepted));
    this.#draw();
    void this.#resume();
  }

  async #connect(): Promise<void> {
    if (!(await this.#gateOpen())) return;
    this.#pairing.open(
      this.#record,
      this.#runtime !== null && this.#runtime.status?.state !== "error",
    );
  }

  /** Every file stays. Only what makes this device a device of the server goes. */
  async disconnect(): Promise<void> {
    await this.#end();
    this.records.forget();
    this.#record = null;
    this.#stopped = null;
    // A pause belongs to the connection that was paused. The next one starts running.
    if (this.preferences.get().paused) this.preferences.set({ paused: false });
    this.log.write("unpaired");
    this.#native.notice(
      doneNotice(
        "Disconnected. Your files stay here. The server's owner can remove this device on the admin page.",
      ),
    );
    this.#draw();
  }

  #dismiss(target: string): void {
    const { dismissed } = this.preferences.get();
    const ids = target === "" ? this.activity.events().map((e) => e.id) : [target];
    this.preferences.set({ dismissed: [...new Set([...ids, ...dismissed])].slice(0, 400) });
    this.#draw();
  }

  #dismissAbout(path: string): void {
    for (const e of this.activity.events()) {
      if (e.code === "conflict-copy" && e.path === path) this.#dismiss(e.id);
    }
  }

  async #openFile(path: string): Promise<void> {
    const file = this.env.vault.getFileByPath(path);
    if (file === null) this.#say("This file is not on this device.");
    else await this.#ui.openFile(file);
  }

  async #openBoth(path: string): Promise<void> {
    const pair = this.#conflictPairs.find((each) => each.path === path);
    const event = this.activity.events().find((e) => e.code === "conflict-copy" && e.path === path);
    await this.#openFile(path);
    const copy = pair?.copyPath ?? event?.otherPath ?? null;
    if (copy !== null) await this.#openFile(copy);
  }

  // This device.

  async #saveDeviceName(typed: string): Promise<void> {
    const record = this.#record;
    if (record === null) return;
    const problem = deviceNameProblem(typed);
    if (problem !== null) {
      this.#show(renameDeviceDialog(typed, problem));
      return;
    }
    const answer = await this.#reads()?.name(typed.trim());
    if (answer === undefined || !answer.ok) {
      const why =
        answer === undefined || answer.problem === "offline"
          ? DEVICE.nameOffline
          : answer.problem === "not-supported"
            ? DEVICE.nameNotSupported
            : DEVICE.nameRefused;
      this.#show(renameDeviceDialog(typed, why));
      return;
    }
    // The name the server keeps is the one shown here too.
    if (this.#record?.storeId !== record.storeId) return;
    this.#record = { ...this.#record, deviceName: answer.value };
    this.records.save(this.#record);
    this.#hide();
    this.#native.notice(doneNotice(DEVICE.renamed(answer.value)));
    this.#draw();
  }

  #ceiling(): number | null {
    return this.#runtime?.ceiling ?? (this.env.phone ? PHONE_ASSUMPTIONS.fileLimit : null);
  }

  /** Without a size, the person chooses one. A new limit takes effect when sync starts again. */
  #setSizeLimit(target: string): void {
    const phone = this.env.phone;
    const now = this.#runtime?.sizeLimit ?? this.facts().host.sizeLimitBytes;
    if (target === "") {
      this.#show(sizeLimitDialog(now, phone, this.#ceiling()));
      return;
    }
    const bytes = target === "none" ? null : Number(target);
    if (!sizeLimitChoices(phone, this.#ceiling()).includes(bytes)) return;
    this.#hide();
    try {
      this.preferences.setKept({ sizeLimit: { bytes } });
    } catch {
      this.#say("The change could not be kept on this device, so nothing changed.");
      return;
    }
    this.#native.notice(doneNotice(DEVICE.limitSet(bytes === null ? null : formatBytes(bytes))));
    // The core's capabilities are fixed for a run, so sync starts again with the new one.
    const record = this.#record;
    if (this.#runtime !== null && record !== null) void this.#restart(record);
    this.#draw();
  }

  // The history of one note.

  #historyProblem(problem: ReadProblem): string {
    if (problem === "offline") return HISTORY.offline;
    if (problem === "not-supported") return HISTORY.notSupported;
    return HISTORY.refused;
  }

  async #openHistory(path: string | null): Promise<void> {
    if (path === null) {
      this.#say(HISTORY.noNote);
      return;
    }
    const reads = this.#reads();
    const file = this.#runtime?.lists.fileAt(path) ?? null;
    if (reads === null || file === null) {
      this.#say(HISTORY.notSynced(path));
      return;
    }
    const read = await reads.history(file, null);
    if (!read.ok) {
      this.#say(this.#historyProblem(read.problem));
      return;
    }
    const current = await reads.version(read.value.latest);
    this.#history = {
      head: read.value,
      pages: [read.value.versions],
      serverHash: current.ok ? current.value.hash : null,
    };
    await this.#drawHistory();
  }

  async #moreHistory(): Promise<void> {
    const shown = this.#history;
    const next = shown?.head.next ?? null;
    if (shown === null || next === null) return;
    const read = await this.#reads()?.history(shown.head.file, next);
    if (read === undefined || !read.ok) {
      this.#say(read === undefined ? HISTORY.offline : this.#historyProblem(read.problem));
      return;
    }
    this.#history = { ...shown, head: read.value, pages: [...shown.pages, read.value.versions] };
    await this.#drawHistory();
  }

  /** The note as it is here, and why it can't be put back now. */
  async #restoreCheck(): Promise<{ readonly text: string | null; readonly off: string | null }> {
    const shown = this.#history;
    if (shown === null) return { text: null, off: HISTORY.refused };
    const { path } = shown.head;
    const file = this.env.vault.getFileByPath(path);
    const text = file === null ? null : await this.env.vault.adapter.read(path).catch(() => null);
    const unsent = this.#runtime?.lists.unsentPaths() ?? [];
    return { text, off: restoreOff(path, { file, text }, unsent, shown.serverHash) };
  }

  async #drawHistory(): Promise<void> {
    const shown = this.#history;
    if (shown === null || this.#ended) return;
    const { off } = await this.#restoreCheck();
    const facts = historyFacts(shown.head, shown.pages, this.facts().clock, off);
    this.#show(ownDialog("history", shown.head.path, historyView(historyModel(facts))));
  }

  #whenOf(revision: string): string {
    const version = this.#history?.pages.flat().find((v) => v.revision === revision);
    return version?.atMs == null ? "an earlier time" : exactTime(version.atMs, this.facts().clock);
  }

  async #lookAtVersion(revision: string, compare: boolean): Promise<void> {
    const shown = this.#history;
    const read = await this.#reads()?.version(revision);
    if (shown === null || read === undefined || !read.ok) {
      const problem = read === undefined || read.ok ? null : read.problem;
      this.#say(problem === null ? HISTORY.refused : this.#historyProblem(problem));
      return;
    }
    const when = this.#whenOf(revision);
    const { path } = shown.head;
    const { kind, text } = read.value;
    const lines = (all: readonly string[]) =>
      h(
        "ul",
        { class: "itsyncs-lines" },
        all.slice(0, 2_000).map((line) => h("li", {}, line)),
      );
    let tree: VElement;
    if (kind !== "text" || text === null) {
      const why = HISTORY.notShown[kind === "text" ? "binary" : kind];
      tree = h("div", { class: "itsyncs-body" }, h("p", {}, why));
    } else if (!compare) {
      tree = h("div", { class: "itsyncs-body" }, lines(text.split("\n")));
    } else {
      const now = (await this.#restoreCheck()).text ?? "";
      const mark = { same: " ", "this-device": "−", server: "+" } as const;
      const parts = foldLines(diffLines(now, text)).filter((part) => !part.folded);
      tree = h(
        "div",
        { class: "itsyncs-body" },
        h("p", {}, parts.length === 0 ? HISTORY.same : HISTORY.compareLine),
        ...parts.map((part) => lines(part.lines.map((line) => `${mark[line.kind]} ${line.text}`))),
      );
    }
    const title = compare ? HISTORY.compareTitle(path, when) : HISTORY.versionTitle(path, when);
    this.#show(ownDialog("version", title, tree));
  }

  /** The old text goes into the note as this device's own edit, only over the text that was checked. */
  async #restoreVersion(revision: string): Promise<void> {
    this.#hide();
    const shown = this.#history;
    if (shown === null) return;
    const { path } = shown.head;
    const check = await this.#restoreCheck();
    const file = this.env.vault.getFileByPath(path);
    if (check.off !== null || check.text === null || file === null) {
      this.#say(check.off ?? HISTORY.changed(path), true);
      return;
    }
    const read = await this.#reads()?.version(revision);
    if (read === undefined || !read.ok || read.value.text === null) {
      const problem = read === undefined || read.ok ? null : read.problem;
      this.#say(problem === null ? HISTORY.refused : this.#historyProblem(problem), true);
      return;
    }
    const before = check.text;
    const wanted = read.value.text;
    try {
      await this.env.changeNote(file, (text) => (text === before ? wanted : text));
    } catch {
      this.#say(HISTORY.changed(path), true);
      return;
    }
    const now = await this.env.vault.adapter.read(path).catch(() => null);
    if (now !== wanted) {
      this.#say(HISTORY.changed(path), true);
      return;
    }
    this.#native.notice(doneNotice(HISTORY.restored(path, this.#whenOf(revision))));
  }

  // Files with two versions.

  #reads(): DeviceReads | null {
    const record = this.#record;
    return record?.consent === true ? new DeviceReads(this.env.request, record) : null;
  }

  /** The second copies this device made, as its record of what happened says. */
  #madeHere(): MadeHere[] {
    return this.activity
      .events()
      .flatMap((e) =>
        e.code === "conflict-copy" && e.path !== null && e.otherPath != null
          ? [{ path: e.path, copyPath: e.otherPath, file: e.file }]
          : [],
      );
  }

  /** The server's list when it answers, else what this device knows. */
  async #gatherConflicts(): Promise<{
    readonly pairs: ConflictPair[];
    readonly fromServer: boolean;
  }> {
    const answer = (await this.#reads()?.conflicts()) ?? null;
    const server = answer?.ok === true ? answer.value : null;
    const exists = (path: string): boolean => this.env.vault.getFileByPath(path) !== null;
    // A second copy that is not on this device yet, or is skipped here, is not shown as one to compare.
    const pairs = conflictPairs(server, this.#madeHere(), exists).filter(
      (pair) => server === null || (exists(pair.path) && exists(pair.copyPath)),
    );
    this.#conflictPairs = pairs;
    return { pairs, fromServer: server !== null };
  }

  async #showConflicts(): Promise<void> {
    const { pairs, fromServer } = await this.#gatherConflicts();
    if (this.#ended) return;
    const tree = conflictListView({ pairs, fromServer });
    this.#show(ownDialog("conflicts", CONFLICT.listTitle, tree));
  }

  #look(): LocalLook {
    return {
      vault: this.env.vault,
      unsent: this.#runtime?.lists.unsentPaths() ?? [],
      open: this.#ui.openPaths(),
    };
  }

  /** The target is the second copy's path, the original's, or the original's file. */
  async #compare(target: string): Promise<void> {
    const find = (pairs: readonly ConflictPair[]) =>
      pairs.find((p) => p.copyPath === target || p.path === target || p.file === target);
    const pair = find((await this.#gatherConflicts()).pairs);
    if (pair === undefined) {
      this.#say("This conflict is no longer in the list, so there is nothing to compare.");
      return;
    }
    const version = async (path: string) => {
      const file = this.env.vault.getFileByPath(path);
      if (file === null) return null;
      const text = /.(md|txt)$/i.test(file.path)
        ? await this.env.vault.adapter.read(file.path).catch(() => null)
        : null;
      return { path: file.path, text, sizeBytes: file.stat.size };
    };
    this.#comparing = pair.path;
    const [thisDevice, server] = [await version(pair.copyPath), await version(pair.path)];
    const safe = await safety(pair, this.#look());
    const at = this.#conflictPairs.indexOf(pair);
    this.#show(
      conflictDialog(
        conflictModel({
          path: pair.path,
          thisDevice,
          server,
          bothOnServer: safe.whyNot === null,
          whyNot: safe.whyNot,
          copyOff: safe.copyOff,
          copyMadeHere: pair.copyMadeHere,
          place: { at: at + 1, of: this.#conflictPairs.length },
        }),
      ),
    );
  }

  /**
   * Keeps one version: the second copy's text goes into the file, or the file stays, and the second
   * copy is deleted to the system's trash. Everything is asked again first, and a file that changed
   * meanwhile stops it before anything is written.
   */
  async #keepVersion(which: "copy" | "server", path: string): Promise<void> {
    this.#hide();
    const pair = (await this.#gatherConflicts()).pairs.find((each) => each.path === path);
    const safe = pair === undefined ? null : await safety(pair, this.#look());
    const blocked =
      safe === null
        ? CONFLICT.stale(path)
        : (safe.whyNot ?? (which === "copy" ? safe.copyOff : null));
    const { vault } = this.env;
    const original = vault.getFileByPath(path);
    const copy = pair === undefined ? null : vault.getFileByPath(pair.copyPath);
    if (blocked !== null || pair === undefined || original === null || copy === null) {
      this.#say(blocked ?? CONFLICT.stale(path), true);
      return;
    }
    try {
      if (which === "copy") {
        const [before, wanted] = [
          await vault.adapter.read(path),
          await vault.adapter.read(pair.copyPath),
        ];
        // Only the text that was checked is replaced.
        await this.env.changeNote(original, (text) => (text === before ? wanted : text));
        if ((await vault.adapter.read(path)) !== wanted) {
          this.#say(CONFLICT.stale(path), true);
          return;
        }
      }
      await vault.trash(copy, true);
    } catch {
      this.#say(CONFLICT.stale(path), true);
      return;
    }
    this.#dismissAbout(path);
    this.#native.notice(doneNotice(CONFLICT.done(path, pair.copyPath)));
  }

  #seeMerge(path: string): void {
    const merge = this.#runtime?.merges.find((each) => each.path === path);
    if (merge === undefined) {
      this.#say(
        "What was combined can't be shown any more. Open the file's history to see its versions.",
      );
      return;
    }
    const mark = { same: " ", "this-device": "−", server: "+" } as const;
    const parts = foldLines(diffLines(merge.device, merge.merged)).filter((part) => !part.folded);
    const tree = h(
      "div",
      { class: "itsyncs-body" },
      h("p", {}, "Lines with + came from the server. Lines with − were replaced by them."),
      ...parts.map((part) =>
        h(
          "ul",
          { class: "itsyncs-lines" },
          part.lines.map((line) => h("li", {}, `${mark[line.kind]} ${line.text}`)),
        ),
      ),
    );
    this.#show(ownDialog("merge", path, tree));
  }

  /** The owner's page is at the address this device was connected to. */
  #openServerPage(): void {
    const address = parseAddress(this.#record?.address ?? "");
    if (address.ok) this.#ui.openAddress(`${address.address}/`);
    else this.#say(NOT_CONNECTED);
  }

  async testConnection(): Promise<void> {
    const address = this.#record?.address;
    if (address === undefined) {
      this.#say(NOT_CONNECTED);
      return;
    }
    const running: ConnectionTestFacts = {
      answers: "running",
      secure: "not-tried",
      ourServer: "not-tried",
      versions: "not-tried",
    };
    const draw = (facts: ConnectionTestFacts): void => {
      this.#test = facts;
      const tree = connectionTestView(connectionTestModel(facts));
      this.#show(ownDialog("connection-test", "Connection test", tree));
    };
    draw(running);
    const answer = await askServer(this.env, address);
    if (this.#test !== running || this.#dialog === null) return;
    if (answer.ok) {
      draw({ answers: "passed", secure: "passed", ourServer: "passed", versions: "passed" });
      return;
    }
    const none = { secure: "not-tried", ourServer: "not-tried", versions: "not-tried" } as const;
    if (answer.problem === "certificate" || answer.problem === "not-secure") {
      draw({ ...none, answers: "passed", secure: "failed" });
    } else if (answer.problem === "not-our-server") {
      draw({ ...none, answers: "passed", secure: "passed", ourServer: "failed" });
    } else if (answer.problem === "version") {
      draw({ answers: "passed", secure: "passed", ourServer: "passed", versions: "failed" });
    } else if (
      answer.problem === "setup-first" ||
      answer.problem === "rate-limited" ||
      answer.problem === "server-paused"
    ) {
      // Our server, which takes nothing now. The status says why.
      draw({ ...none, answers: "passed", secure: "passed", ourServer: "passed" });
    } else draw({ ...none, answers: "failed" });
  }

  // Support.

  /** Codes and counts. No name of a file, no address, no token and no word of a note. */
  details(): string {
    const facts = this.facts();
    const { env } = this;
    const runtime = this.#runtime;
    const rows: readonly (readonly [string, unknown])[] = [
      ["plugin", env.pluginVersion],
      ["obsidian", env.appVersion],
      ["platform", env.platform],
      ["time", isoTime(env.nowMs())],
      ["connected", facts.connected],
      ["testServer", this.#record?.testServer ?? false],
      ["firstSyncDone", this.#record?.firstSyncDone ?? false],
      ["running", runtime?.host.driver.running ?? false],
      ["stopped", this.#stopped ?? "no"],
      ["state", facts.status?.state ?? "none"],
      ["lastErrorCode", facts.status?.detail.lastErrorCode ?? "none"],
      ["nextStep", facts.status?.detail.nextStep ?? "none"],
      ["waiting", facts.status?.detail.queueLength ?? 0],
      ["blocked", facts.blocked.length],
      ["held", facts.held.length],
      ["missing", facts.missing.length],
      ["notHere", facts.exclusions.length],
      ["skipped", facts.host.skippedFolders.length],
      ["fullCheck", facts.host.fullCheck !== null],
      ["files", env.vault.getFiles().length],
      ["protocol", facts.host.protocolVersion ?? "unknown"],
      [
        "lastChecked",
        facts.host.lastCheckedMs === null ? "never" : isoTime(facts.host.lastCheckedMs),
      ],
      ["diskFull", facts.host.diskFull !== null],
      ["stalled", runtime?.stalled ?? false],
      ["hold", this.hold()?.kind ?? "none"],
      ["paused", this.preferences.get().paused],
      ["otherSync", this.#otherSync.length],
      ["release", this.release],
      ["serverSays", facts.host.serverSays ?? "nothing"],
    ];
    return `${rows.map(([name, value]) => `${name}: ${String(value)}`).join("\n")}\n\n${this.log.text()}\n`;
  }

  async copyDetails(): Promise<void> {
    try {
      await this.env.copy(this.details());
      this.#native.notice(doneNotice("The details are copied. They hold no text from your notes."));
    } catch {
      this.#say("The details could not be copied.");
    }
  }
}
