/**
 * The steps of connecting, over the interface's own screens. Nothing is sent to a server before the
 * person says "Continue", the code is used up only by "Connect this device", and no file is touched
 * before "Start first sync".
 */
import {
  type Action,
  type NativeDialog,
  type NativeValues,
  type PairingFacts,
  pairingDialog,
  pairingModel,
} from "@obsidockd/ui";
import type { DeviceRecord, DeviceRecords, PreferenceStore } from "./device-record.js";
import type { PluginEnvironment } from "./environment.js";
import type { FirstSyncStep } from "./first-sync.js";
import type { VaultGate } from "./guard.js";
import type { LogBook } from "./log-book.js";
import type { OtherSyncFinding } from "./other-sync.js";
import {
  askServer,
  codeReadable,
  pairWith,
  parseAddress,
  parseLink,
  parseLinkText,
  type Refusal,
} from "./pairing.js";

export type QrScanResult =
  | { readonly kind: "scanned"; readonly raw: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "denied" }
  | { readonly kind: "unavailable" };

export interface PairingFlowOptions {
  readonly env: PluginEnvironment;
  readonly appName: string;
  readonly guard: VaultGate;
  /** True in a release build: no vault says that it is a test vault, so none is asked to. */
  readonly release: boolean;
  /** Optional in-app QR code scanner offered on Step 1 of connecting. */
  readonly scanQr?: () => Promise<QrScanResult>;
  /** The look at both sides before the first sync. `changed` asks for the dialog to be drawn. */
  firstSync(record: DeviceRecord, changed: () => void): FirstSyncStep;
  /** The person starts the first sync beside these signs of another sync tool. */
  syncBeside(found: readonly OtherSyncFinding[]): void;
  readonly log: LogBook;
  readonly records: DeviceRecords;
  readonly preferences: PreferenceStore;
  show(dialog: NativeDialog): void;
  hide(): void;
  /** The server knows this device now. Nothing is synced yet. */
  paired(record: DeviceRecord): void;
  /** The person started the first sync. */
  begin(record: DeviceRecord): Promise<void>;
}

const CONSENT =
  "This is a test vault. It holds copies only, and I want the prototype to sync it with this server.";

const START: PairingFacts = {
  appName: "",
  step: 1,
  again: false,
  address: "",
  code: "",
  deviceName: "",
  serverName: null,
  vaultName: null,
  alreadyConnectedTo: null,
  problem: null,
  problemCode: null,
  localFiles: null,
  serverFiles: null,
  otherSync: null,
  progress: null,
  secondCopies: null,
};

export class PairingFlow {
  readonly #options: PairingFlowOptions;
  #facts: PairingFacts | null = null;
  #record: DeviceRecord | null = null;
  #consent = false;
  #step: FirstSyncStep | null = null;
  #chunkSize: number | null = null;
  /** A step that waits for the server. A second tap does nothing. */
  #busy = false;
  /** Counts the openings, so an answer that comes after the person left is dropped. */
  #turn = 0;

  constructor(options: PairingFlowOptions) {
    this.#options = options;
  }

  /** Opens at the first step, or at the third when the device is paired and has not started. */
  open(record: DeviceRecord | null, connected: boolean): void {
    this.#reset();
    const { env, preferences } = this.#options;
    if (record !== null && !record.consent) {
      this.#record = record;
      this.#third(record);
      return;
    }
    const shown = record === null ? null : parseAddress(record.address);
    this.#set({
      ...START,
      appName: this.#options.appName,
      canScanQr: this.#options.scanQr !== undefined,
      again: record !== null && !connected,
      alreadyConnectedTo: connected && shown?.ok === true ? shown.shown : null,
      address: record?.address ?? preferences.get().lastAddress,
      deviceName:
        record?.deviceName ?? this.#before(record?.address ?? null)?.name ?? defaultName(env),
    });
  }

  /** A pairing link: straight to the second step, which shows the address. False for another link. */
  async openLink(params: Readonly<Record<string, string>>): Promise<boolean> {
    const link = parseLink(params);
    if (link === null) return false;
    this.#reset();
    this.#facts = {
      ...START,
      appName: this.#options.appName,
      deviceName: defaultName(this.#options.env),
      address: link.address,
      code: link.code,
    };
    await this.#first();
    return true;
  }

  /** True when the action is one of this flow. */
  act(action: Action, values: NativeValues): boolean {
    const facts = this.#facts;
    if (facts === null) return action.kind.startsWith("pair-");
    if (facts.step === 3 && this.#step?.act(action.kind) === true) {
      this.#draw();
      return true;
    }
    switch (action.kind) {
      case "connect":
        // "Connect to another server": the person has read that this vault is connected.
        if (facts.alreadyConnectedTo === null) return false;
        this.#set({ ...facts, alreadyConnectedTo: null });
        return true;
      case "pair-next":
        this.#keep(values);
        if (!this.#busy) void (this.#facts?.step === 2 ? this.#second() : this.#first());
        return true;
      case "pair-scan":
        this.#keep(values);
        if (!this.#busy) void this.#scan();
        return true;
      case "pair-back":
        this.#keep(values);
        this.#set({
          ...(this.#facts ?? facts),
          step: 1,
          problem: null,
          problemCode: null,
          scanNotice: null,
        });
        return true;
      case "pair-understand":
        this.#consent = !this.#consent;
        this.#draw();
        return true;
      case "pair-start":
        void this.#start();
        return true;
      case "pair-cancel":
      case "pair-done":
        this.#reset();
        this.#options.hide();
        return true;
      case "close":
        this.#reset();
        return false;
      default:
        return false;
    }
  }

  firstSyncDone(secondCopies: number): void {
    if (this.#facts?.step === 4) this.#set({ ...this.#facts, step: 5, secondCopies });
  }

  /** The folders this device skips changed while the third step is open: the numbers are made again. */
  rulesChanged(): void {
    if (this.#facts?.step !== 3 || this.#step === null) return;
    this.#step.begin();
    // Drawn at once: the numbers of the older rule must not stand while the new ones are made.
    this.#draw();
  }

  #reset(): void {
    this.#step?.stop();
    this.#step = null;
    this.#turn++;
    this.#facts = null;
    this.#record = null;
    this.#consent = false;
    this.#busy = false;
  }

  #keep(values: NativeValues): void {
    if (this.#facts === null) return;
    const { address, code, deviceName } = this.#facts;
    if (this.#facts.step === 2) {
      this.#facts = { ...this.#facts, deviceName: values.deviceName ?? deviceName };
      return;
    }
    const rawAddress = values.address?.trim() ?? address;
    const rawCode = values.code ?? code;
    const pasted = parseLinkText(rawAddress) ?? parseLinkText(rawCode);
    this.#facts =
      pasted !== null
        ? { ...this.#facts, address: pasted.address, code: pasted.code, scanNotice: null }
        : { ...this.#facts, address: rawAddress, code: rawCode };
  }

  async #scan(): Promise<void> {
    const { scanQr } = this.#options;
    if (scanQr === undefined || this.#facts === null) return;
    const turn = this.#turn;
    const outcome = await scanQr();
    if (turn !== this.#turn || this.#facts === null) return;
    if (outcome.kind === "cancelled") {
      this.#draw();
      return;
    }
    if (outcome.kind === "denied") {
      this.#set({
        ...this.#facts,
        problem: null,
        problemCode: null,
        scanNotice:
          "Camera access was turned down. Nothing on this device was changed. Allow the camera, or copy the link on the admin page and paste it into Server address.",
      });
      return;
    }
    if (outcome.kind === "unavailable") {
      this.#set({
        ...this.#facts,
        problem: null,
        problemCode: null,
        scanNotice:
          "This device could not read a QR code here. Nothing on this device was changed. Copy the link on the admin page and paste it into Server address.",
      });
      return;
    }
    const link = parseLinkText(outcome.raw);
    if (link !== null) {
      this.#facts = {
        ...this.#facts,
        address: link.address,
        code: link.code,
        problem: null,
        problemCode: null,
        scanNotice: null,
      };
      await this.#first();
      return;
    }
    const onlyAddress = parseAddress(outcome.raw);
    if (onlyAddress.ok) {
      this.#set({
        ...this.#facts,
        address: onlyAddress.address,
        problem: null,
        problemCode: null,
        scanNotice:
          "The server address was filled in from the QR code. Type the code shown on the admin page to continue.",
      });
      return;
    }
    this.#set({
      ...this.#facts,
      problem: null,
      problemCode: null,
      scanNotice:
        "That QR code is not a connect code. Nothing on this device was changed. Scan the QR code shown under Add a device on the admin page.",
    });
  }

  #set(facts: PairingFacts): void {
    this.#facts = facts;
    this.#draw();
  }

  #draw(): void {
    if (this.#facts === null) return;
    if (this.#facts.step === 3 && this.#step !== null) {
      this.#options.show(this.#withConsent(this.#step.dialog()));
      return;
    }
    this.#options.show(pairingDialog(pairingModel(this.#facts)));
  }

  /**
   * The guard's second half: a server that was not started for tests syncs a vault only when the
   * person says here that it is a test vault.
   */
  #withConsent(dialog: NativeDialog): NativeDialog {
    if (this.#options.release || this.#record?.testServer === true) return dialog;
    const off = this.#consent ? null : "Tick the box above first.";
    return {
      ...dialog,
      blocks: [
        ...dialog.blocks,
        { kind: "toggle", label: CONSENT, on: this.#consent, action: { kind: "pair-understand" } },
      ],
      buttons: dialog.buttons.map((b) =>
        b.action.kind === "pair-start" ? { ...b, off: b.off ?? off } : b,
      ),
    };
  }

  #refused({ problem, code }: Refusal, step: PairingFacts["step"]): void {
    this.#options.log.write("pairing-refused");
    if (this.#facts === null) return;
    this.#set({ ...this.#facts, busy: false, step, problem, problemCode: code });
  }

  /** The address and the code are read, and the server is asked whether it is one of ours. */
  async #first(): Promise<void> {
    const facts = this.#facts;
    if (facts === null) return;
    const { address, code } = facts;
    const parsed = parseAddress(address);
    if (!parsed.ok)
      return this.#refused({ ok: false, problem: parsed.problem, code: "address" }, 1);
    if (!codeReadable(code)) {
      return this.#refused({ ok: false, problem: "code-wrong", code: "code" }, 1);
    }
    const turn = this.#turn;
    this.#busy = true;
    this.#set({ ...facts, busy: true });
    const answer = await askServer(this.#options.env, parsed.address);
    if (turn !== this.#turn || this.#facts === null) return;
    this.#busy = false;
    this.#facts = {
      ...this.#facts,
      busy: false,
      address: parsed.address,
      serverName: parsed.shown,
    };
    if (!answer.ok) return this.#refused(answer, answer.problem === "version" ? 2 : 1);
    this.#chunkSize = answer.chunkSize;
    this.#options.preferences.set({ lastAddress: parsed.address });
    this.#set({ ...this.#facts, step: 2, problem: null, problemCode: null });
  }

  /** The code is exchanged for this device's token. */
  async #second(): Promise<void> {
    const facts = this.#facts;
    if (facts === null) return;
    const { env, guard, log, records } = this.#options;
    if (!(await guard.check()).ok) {
      this.#reset();
      this.#options.hide();
      return;
    }
    const turn = this.#turn;
    const deviceName = facts.deviceName.trim() || defaultName(env);
    const before = this.#before(facts.address);
    this.#busy = true;
    this.#set({ ...facts, deviceName, busy: true });
    log.write("pairing-tried");
    const answer = await pairWith(env, {
      address: facts.address,
      code: facts.code,
      deviceName,
      platform: env.platform,
      pluginVersion: env.pluginVersion,
      replaces: before?.device ?? null,
    });
    // The code is used up now, so what the server answered is kept even when the person left.
    if (!answer.ok) {
      if (turn !== this.#turn) return;
      this.#busy = false;
      const onCode = ["code-wrong", "code-used", "code-expired", "too-many-tries"];
      this.#refused(answer, onCode.includes(answer.problem) ? 1 : 2);
      return;
    }
    const record: DeviceRecord = {
      version: 1,
      storeId: newStoreId(env),
      address: facts.address,
      vault: answer.vault,
      device: answer.device,
      token: answer.token,
      deviceName: answer.name ?? deviceName,
      pairedAtMs: env.nowMs(),
      testServer: answer.testServer,
      consent: false,
      firstSyncDone: false,
      chunkSize: this.#chunkSize,
    };
    try {
      records.save(record);
    } catch {
      if (turn !== this.#turn) return;
      this.#busy = false;
      this.#refused({ ok: false, problem: "unknown", code: "not-kept" }, 2);
      return;
    }
    this.#options.preferences.set({
      lastDevice: { address: record.address, device: record.device, name: record.deviceName },
    });
    log.write("paired", { testServer: record.testServer });
    this.#options.paired(record);
    if (turn !== this.#turn) return;
    this.#busy = false;
    this.#record = record;
    this.#third(record);
  }

  /**
   * What this vault was at the server of the address before: its record, or what was kept after a
   * disconnect. Null for another server.
   */
  #before(address: string | null): { readonly device: string; readonly name: string } | null {
    const kept = this.#options.records.load();
    if (kept !== null && (address === null || kept.address === address)) {
      return { device: kept.device, name: kept.deviceName };
    }
    const last = this.#options.preferences.get().lastDevice;
    return last !== null && (address === null || last.address === address) ? last : null;
  }

  #third(record: DeviceRecord): void {
    const shown = parseAddress(record.address);
    this.#step?.stop();
    this.#step = this.#options.firstSync(record, () => {
      if (this.#facts?.step === 3) this.#draw();
    });
    this.#step.begin();
    this.#set({
      ...START,
      appName: this.#options.appName,
      step: 3,
      address: record.address,
      deviceName: record.deviceName,
      serverName: shown.ok ? shown.shown : null,
      vaultName: record.vault,
      localFiles: this.#options.env.vault.getFiles().length,
    });
  }

  async #start(): Promise<void> {
    const record = this.#record;
    if (record === null || this.#facts?.step !== 3) return;
    if (!this.#options.release && !record.testServer && !this.#consent) return;
    const step = this.#step;
    if (step === null || !step.ready()) return;
    step.stop();
    this.#options.syncBeside(step.otherSync);
    const started: DeviceRecord = { ...record, consent: true };
    this.#options.records.save(started);
    this.#record = started;
    this.#options.paired(started);
    this.#set({ ...this.#facts, step: 4, progress: { done: null, total: null } });
    await this.#options.begin(started);
  }
}

function defaultName(env: PluginEnvironment): string {
  const names = {
    windows: "Windows computer",
    macos: "Mac",
    linux: "Linux computer",
    android: "Android device",
    ios: "iPhone or iPad",
  } as const;
  return names[env.platform];
}

/** Random, so a new pairing never takes up the database of an old one. */
function newStoreId(env: PluginEnvironment): string {
  const bytes = new Uint8Array(16);
  env.fill(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
