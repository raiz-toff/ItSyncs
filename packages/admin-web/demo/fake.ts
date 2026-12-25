/**
 * The client of the demo and the tests. It answers as the server would: while sync is paused it
 * refuses everything but the three actions that end a pause, and a decision is taken file by file.
 * It can be slow, refuse, or give no answer.
 */
import { FAKE_CLOCK } from "@obsidockd/ui/testing";
import {
  ACTIONS_WHILE_HELD,
  type DeletedFileFacts,
  type DeletedSort,
  type DeleteHoldState,
  type RestoreResultFacts,
  type ServerFacts,
  type StorageFacts,
} from "@obsidockd/ui-admin";
import { FAKE_VAULT, fakeDevice } from "@obsidockd/ui-admin/testing";
import type {
  AdminClient,
  Answer,
  AuthenticatorSetup,
  ChangeProof,
  CodeAnswer,
  CodesAnswer,
  Command,
  DeletedPage,
  FilePage,
  HistoryPage,
  KeepAnswer,
  Offer,
  PairAnswer,
  PairState,
  PasskeyAsk,
  Read,
  SecondProof,
  SelfTest,
  SetupAnswer,
  Snapshot,
} from "#src/data/client.js";
import type {
  AccountFacts,
  AdminFacts,
  ContentFacts,
  PasskeyFacts,
  PasskeysFacts,
  UpdateFacts,
} from "#src/data/facts.js";
import { admin, fakeDeleted, fakeFiles, fakeStorage, fakeVersions } from "./scenes.js";

export interface FakeOptions {
  /** Until an answer comes. */
  readonly latencyMs?: number;
  /** What every action is answered with. */
  readonly fail?: { readonly refused: string } | "no-answer" | null;
  readonly manyFiles?: boolean;
  /** Shows that the page is on its way until the first answer, as a real one does. */
  readonly startLoading?: boolean;
  /** What this server does not do, as an older one. */
  readonly missing?: readonly string[];
  /** What it does beyond the usual: `backup-now` and `export-vault`, as one with those functions. */
  readonly offered?: readonly string[];
  /** Which deleted files it has. */
  readonly deleted?: "few" | "many" | "long" | "none";
  /** The check for a connected device gets no answer. */
  readonly pairStateFails?: boolean;
  /** The password was given a while ago, so new recovery codes ask for it again. */
  readonly proofOld?: boolean;
  /** The authenticator app is on, also where the page is signed out and no facts say so. */
  readonly authenticator?: boolean;
  /**
   * What "Check now" finds at the made-up GitHub: a version, or `nobody` for a server that reaches
   * no one. Left out: what the scene shows already.
   */
  readonly finds?: string | null;
}

/** What the demo's server hands an authenticator app. It opens nothing anywhere. */
export const FAKE_SETUP: AuthenticatorSetup = {
  key: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
  link: "otpauth://totp/ItSyncs:home.example.net?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=ItSyncs",
  name: "home.example.net",
};
/** Six digits the demo takes for wrong, and six it takes for the code of another time. */
export const FAKE_WRONG_CODE = "000000";
export const FAKE_EARLY_CODE = "999999";

/** The recovery codes of the demo. They open nothing anywhere. */
export const FAKE_CODES: readonly string[] = [
  "7KQ2-MXHD-93TB-WRPA-4NZC",
  "HV8E-2JQY-KD5M-T7XB-R3GW",
  "N4PA-XW9C-6HTK-QJ2E-ZM8D",
  "B6ZR-T3GN-VY7Q-8KHC-XE2P",
  "QD9M-5XKE-HB4W-ZT6J-N7RA",
  "W3TC-RJ7B-PN8Z-2MXQ-KH5E",
  "E8GK-ZQ4H-XC2R-J9WN-B6TD",
  "JX5N-KB8P-2WEM-HR3Z-Q9CT",
  "T2WH-9ECZ-RK6J-NB4D-XP7M",
  "ZM7B-HN3T-QE9X-C5KR-W8JG",
];

const plainCode = (code: string): string => code.replaceAll(/[\s-]/g, "").toUpperCase();

/**
 * Where the made-up server takes passkeys: at the address the demo was opened at, when a browser
 * takes them there, and else at `localhost`, as the real server does on its own machine.
 */
function passkeyPlace(): Pick<PasskeysFacts, "here" | "address"> {
  if (typeof location === "undefined") return { here: true, address: "https://home.example.net" };
  if (location.hostname === "localhost" || location.protocol === "https:") {
    return { here: true, address: location.origin };
  }
  return { here: false, address: `http://localhost:${location.port}` };
}

const randomText = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
};

/** More than the server tells at once, so the tests of long lists have one. */
const FILES_A_PAGE = 1000;
const DELETED_A_PAGE = 200;

const done: Answer = { kind: "done" };
const refused = (reason: string): Answer => ({ kind: "refused", reason });

/** The sign that a new device was connected, some time after its code was shown. */
const CONNECTS_AFTER_MS = 6000;

export class FakeAdminClient implements AdminClient {
  #snapshot: Snapshot;
  readonly #target: Snapshot;
  readonly #options: FakeOptions;
  readonly #listeners = new Set<() => void>();
  /** Everything that was asked, for the tests. */
  readonly asked: Command[] = [];
  #codes = 0;
  #deleted: readonly DeletedFileFacts[];
  readonly #codeAt = new Map<string, number>();
  #online: boolean;
  /** Whether the made-up server asks for the authenticator app's code. */
  #appOn: boolean;
  #setUp = false;
  /** The passkeys of the made-up server. Null: it has none to offer. */
  #passkeys: PasskeysFacts | null;
  /** What each passkey calls itself, as a browser sends it, by its number in the list. */
  readonly #credentials = new Map<string, string>();
  #passkeyAsked = false;

  constructor(snapshot: Snapshot, options: FakeOptions = {}) {
    this.#options = options;
    this.#passkeys = (options.missing ?? []).includes("passkeys")
      ? null
      : {
          proved: false,
          most: 20,
          list: [],
          ...snapshot.facts?.account?.passkeys,
          ...passkeyPlace(),
        };
    this.#target = this.#told(snapshot);
    this.#snapshot =
      options.startLoading === true
        ? { ...this.#target, phase: "loading", facts: null, loadedAt: null }
        : this.#target;
    this.#online = !snapshot.offline;
    this.#appOn = options.authenticator ?? snapshot.facts?.account?.authenticator?.on ?? false;
    this.#deleted = fakeDeleted(
      (snapshot.facts?.server.vaults.length ?? 0) === 0 ? "none" : (options.deleted ?? "few"),
    );
  }

  getSnapshot = (): Snapshot => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** For the tests: the server goes away, or comes back. */
  setOnline(online: boolean): void {
    this.#online = online;
    this.#set({ offline: !online });
  }

  async refresh(): Promise<void> {
    await this.#wait();
    if (this.#snapshot.phase === "loading") this.#set(this.#target);
    else if (this.#online) this.#set({ offline: false });
  }

  /** The made-up server changes only when a test says so. */
  async check(): Promise<void> {}

  /** As the real server of today: no backup and no export from the page, unless a scene says so. */
  offers(kind: Offer): boolean {
    if ((this.#options.missing ?? []).includes(kind)) return false;
    if (kind === "backup-now" || kind === "export-vault") {
      return (this.#options.offered ?? []).includes(kind);
    }
    return true;
  }

  async keepConflict(id: string, side: "file" | "copy"): Promise<KeepAnswer> {
    this.kept.push({ id, side });
    await this.#wait();
    const { fail } = this.#options;
    if (fail === "no-answer" || !this.#online) return { kind: "no-answer" };
    if (fail !== null && fail !== undefined) return { kind: "refused", reason: fail.refused };
    const facts = this.#snapshot.facts;
    if (facts === null) return { kind: "no-answer" };
    if (facts.server.hold !== null) return { kind: "refused", reason: "server-held" };
    this.#facts({ ...facts, conflicts: (facts.conflicts ?? []).filter((c) => c.id !== id) });
    return { kind: "done", outcome: "kept" };
  }

  /** Every side of a conflict that was asked to be kept, for the tests. */
  readonly kept: { readonly id: string; readonly side: "file" | "copy" }[] = [];
  /** Every restore of deleted files that was asked for, for the tests. */
  readonly restored: string[][] = [];

  async storage(): Promise<Read<StorageFacts>> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    if (!this.offers("storage")) return { kind: "not-offered" };
    const facts = this.#snapshot.facts;
    return facts === null
      ? { kind: "no-answer" }
      : { kind: "ok", value: fakeStorage(facts, this.#deleted) };
  }

  async deleted(
    vault: string,
    find: string,
    sort: DeletedSort,
    after: string | null,
  ): Promise<Read<DeletedPage>> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    if (!this.offers("deleted-files")) return { kind: "not-offered" };
    const facts = this.#snapshot.facts;
    const first = facts?.server.vaults[0]?.id;
    const by: Readonly<Record<DeletedSort, (a: DeletedFileFacts, b: DeletedFileFacts) => number>> =
      {
        newest: (a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0),
        oldest: (a, b) => (a.deletedAt ?? 0) - (b.deletedAt ?? 0),
        name: (a, b) => a.path.toLowerCase().localeCompare(b.path.toLowerCase()),
        largest: (a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0),
      };
    const all = (vault === first ? this.#deleted : [])
      .filter((file) => file.path.toLowerCase().includes(find.toLowerCase()))
      .sort(by[sort]);
    const start = Number(after ?? 0);
    const files = all.slice(start, start + DELETED_A_PAGE);
    const end = start + files.length;
    return {
      kind: "ok",
      value: {
        files,
        next: end < all.length ? String(end) : null,
        total: all.length,
        serving: facts?.server.hold === null,
      },
    };
  }

  /**
   * As the server: each file comes back, or not, with its reason. A file whose name holds "quote"
   * comes back under another name, as one whose place was taken.
   */
  async restoreDeleted(
    _vault: string,
    files: readonly Pick<DeletedFileFacts, "id" | "base" | "path">[],
    told: (done: number) => void = () => {},
  ): Promise<readonly RestoreResultFacts[]> {
    this.restored.push(files.map((file) => file.id));
    await this.#wait();
    const { fail } = this.#options;
    const why =
      fail === "no-answer" || !this.#online
        ? "no-answer"
        : fail !== null && fail !== undefined
          ? fail.refused
          : null;
    const results = files.map(({ id, path }): RestoreResultFacts => {
      if (why !== null) return { id, path, kind: "not-restored", restoredAs: null, reason: why };
      if (!path.includes("quote"))
        return { id, path, kind: "restored", restoredAs: null, reason: null };
      const dot = path.lastIndexOf(".");
      const restoredAs = `${path.slice(0, dot)} (restored)${path.slice(dot)}`;
      return { id, path, kind: "restored-elsewhere", restoredAs, reason: null };
    });
    const back = new Set(results.filter((r) => r.kind !== "not-restored").map((r) => r.id));
    this.#deleted = this.#deleted.filter((file) => !back.has(file.id));
    told(results.length);
    const facts = this.#snapshot.facts;
    // As the real client after a change: the page is loaded anew.
    if (back.size > 0 && facts !== null) this.#facts({ ...facts });
    return results;
  }

  async act(command: Command): Promise<Answer> {
    this.asked.push(command);
    await this.#wait();
    const { fail } = this.#options;
    if (fail === "no-answer" || !this.#online) return { kind: "no-answer" };
    if (fail !== null && fail !== undefined) return refused(fail.refused);
    const facts = this.#snapshot.facts;
    const free = [
      "rename-device",
      "remove-device",
      "create-vault",
      "rename-vault",
      "dismiss-alert",
      "bring-alert-back",
      "set-default-set",
      "check-for-update",
      "set-update-check",
      "dismiss-update",
      "show-update",
    ];
    const whileHeld = [...ACTIONS_WHILE_HELD, ...free] as readonly string[];
    if (facts !== null && facts.server.hold !== null && !whileHeld.includes(command.kind)) {
      return refused("server-held");
    }
    return this.#do(command);
  }

  #do(command: Command): Answer {
    const facts = this.#snapshot.facts ?? admin(this.#firstServer());
    const { server } = facts;
    const put = (patch: Partial<ServerFacts>): Answer =>
      this.#facts({ ...facts, server: { ...server, ...patch } });
    switch (command.kind) {
      case "accept-hold":
        return this.#decide(facts, command.target, "accepted");
      case "restore-hold":
        return this.#decide(facts, command.target, "restored");
      case "confirm-restore":
      case "adopt-volume": {
        const reason = command.kind === "adopt-volume" ? "wrong-volume" : "restore-suspected";
        if (server.hold?.reason !== reason) return refused("not-held");
        return put({ hold: null, phase: "serving", devicesWait: true });
      }
      case "confirm-device-list":
        return put({
          devicesWait: false,
          devices: server.devices.map((d) => ({ ...d, suspended: false })),
        });
      case "use-disk-version":
        return put({
          findings: server.findings.map((f) =>
            f.findingId === command.target ? { ...f, state: "applied" as const } : f,
          ),
        });
      case "web-delete":
      case "restore-file":
        return put({
          findings: server.findings.map((f) =>
            f.findingId === command.target ? { ...f, state: "resolved" as const } : f,
          ),
        });
      case "remove-device":
        return put({ devices: server.devices.filter((d) => d.state.device !== command.target) });
      case "rename-device":
        return put({
          devices: server.devices.map((d) =>
            d.state.device === command.target ? { ...d, name: command.name } : d,
          ),
        });
      case "dismiss-alert": {
        const gone = server.alerts.find((a) => a.id === command.target);
        if (gone !== undefined) this.#dismissed.push(gone);
        return put({ alerts: server.alerts.filter((a) => a.id !== command.target) });
      }
      case "bring-alert-back": {
        const back = this.#dismissed.find((a) => a.id === command.target);
        return put({ alerts: back === undefined ? server.alerts : [back, ...server.alerts] });
      }
      case "restore-vault": {
        const vault = server.vaults.find((v) => v.id === command.target);
        return this.#facts({
          ...facts,
          undoPoints: [
            {
              id: `undo-${this.#codes++}`,
              vaultName: vault?.name ?? "",
              restoredTo: command.to,
              madeAt: FAKE_CLOCK.nowMs,
              running: null,
              left: [],
            },
            ...(facts.undoPoints ?? []),
          ],
        });
      }
      case "undo-vault-restore":
      case "delete-undo-point":
        return this.#facts({
          ...facts,
          undoPoints: (facts.undoPoints ?? []).filter((u) => u.id !== command.target),
        });
      case "backup-now":
        return this.#facts({
          ...facts,
          backup: {
            place: facts.backup?.place ?? "backups",
            files: 8312,
            lastAt: FAKE_CLOCK.nowMs,
          },
        });
      case "set-default-set":
        document.documentElement.dataset.defaultSet = command.set ?? "";
        return this.#facts({
          ...facts,
          settings: { ...facts.settings, defaultSet: command.set },
        });
      case "create-vault": {
        const trimmed = command.name.trim();
        if (trimmed === "") return refused("bad-vault-name");
        if (server.vaults.some((v) => v.name.toLowerCase() === trimmed.toLowerCase())) {
          return refused("vault-exists");
        }
        const slug =
          trimmed
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "") || "vault";
        return put({
          vaults: [
            ...server.vaults,
            {
              ...FAKE_VAULT,
              id: server.vaults.some((v) => v.id === slug)
                ? `${slug}-${server.vaults.length + 1}`
                : slug,
              name: trimmed,
              files: 0,
              bytesUsed: 0,
              devices: 0,
              lastChangeAt: null,
            },
          ],
        });
      }
      case "rename-vault": {
        const trimmed = command.name.trim();
        if (trimmed === "") return refused("bad-vault-name");
        if (
          server.vaults.some(
            (v) => v.id !== command.target && v.name.toLowerCase() === trimmed.toLowerCase(),
          )
        ) {
          return refused("vault-exists");
        }
        return put({
          vaults: server.vaults.map((v) => (v.id === command.target ? { ...v, name: trimmed } : v)),
        });
      }
      case "restore-version":
      case "export-vault":
        return done;
      case "check-for-update":
      case "set-update-check":
      case "dismiss-update":
      case "show-update":
        return this.#update(facts, command);
      default:
        return command satisfies never;
    }
  }

  #dismissed: ServerFacts["alerts"][number][] = [];

  /** As the server: it asks its GitHub, turns the check on or off, and hides a notice. */
  #update(
    facts: AdminFacts,
    command: Extract<
      Command,
      { kind: "check-for-update" | "set-update-check" | "dismiss-update" | "show-update" }
    >,
  ): Answer {
    const update = facts.settings.update ?? null;
    if (update === null) return refused("off");
    const put = (patch: Partial<UpdateFacts>): Answer =>
      this.#facts({ ...facts, settings: { ...facts.settings, update: { ...update, ...patch } } });
    if (command.kind === "set-update-check") {
      if (update.check === "off-by-setting") return refused("off-by-setting");
      return command.on
        ? put({ check: "on", checkedAt: FAKE_CLOCK.nowMs, result: "current" })
        : put({ check: "off", checkedAt: null, result: null, latest: null, dismissed: false });
    }
    if (command.kind === "check-for-update") {
      if (update.check !== "on") return refused("off");
      if (this.#checked) return refused("too-soon");
      this.#checked = true;
      const finds = this.#options.finds ?? update.latest;
      if (finds === "nobody") return put({ checkedAt: FAKE_CLOCK.nowMs, result: "not-reached" });
      return put({
        checkedAt: FAKE_CLOCK.nowMs,
        result: finds === null ? "current" : "newer",
        latest: finds,
        dismissed: finds === update.latest && update.dismissed,
      });
    }
    if (command.target !== update.latest) return refused("unknown-target");
    return put({ dismissed: command.kind === "dismiss-update" });
  }

  /** "Check now" was pressed a moment ago. */
  #checked = false;

  #decide(facts: AdminFacts, target: string, state: DeleteHoldState): Answer {
    const hold = facts.server.holds.find((x) => x.holdId === target);
    if (hold === undefined) return refused("unknown-target");
    if (hold.state !== "pending") return refused("not-pending");
    const holds = facts.server.holds.map((x) => (x.holdId === target ? { ...x, state } : x));
    return this.#facts({ ...facts, server: { ...facts.server, holds } });
  }

  async files(find: string, after: string | null): Promise<Read<FilePage>> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    const all = fakeFiles(this.#options.manyFiles === true).filter((f) =>
      f.path.toLowerCase().includes(find.toLowerCase()),
    );
    const start = Number(after ?? 0);
    const files = all.slice(start, start + FILES_A_PAGE);
    const end = start + files.length;
    return { kind: "ok", value: { files, next: end < all.length ? String(end) : null } };
  }

  async history(fileId: string, _after: string | null): Promise<Read<HistoryPage>> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    const all = fakeFiles(this.#options.manyFiles === true);
    const file = all.find((f) => f.id === fileId) ?? all[0];
    if (file === undefined) return { kind: "no-answer" };
    return { kind: "ok", value: { facts: fakeVersions(file), next: null } };
  }

  async version(revision: string): Promise<Read<ContentFacts>> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    const text = `# Plan\n\nBuy seeds.\nWater the beds (${revision}).\n`;
    return {
      kind: "ok",
      value: { path: "Garden/Plan.md", sizeBytes: text.length, kind: "text", text },
    };
  }

  async conflictContents(
    _id: string,
  ): Promise<Read<{ readonly server: ContentFacts; readonly copy: ContentFacts }>> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    const picture = (path: string): ContentFacts => ({
      path,
      sizeBytes: 48_200,
      kind: "binary",
      text: null,
    });
    return {
      kind: "ok",
      value: { server: picture("plan.png"), copy: picture("plan copy.png") },
    };
  }

  async pair(_vaultId: string, _again?: string): Promise<PairAnswer> {
    await this.#wait();
    const { fail } = this.#options;
    if (fail === "no-answer" || !this.#online) return { kind: "no-answer" };
    if (fail !== null && fail !== undefined) return { kind: "refused", reason: fail.refused };
    this.#codes += 1;
    const id = `pairing-${this.#codes}`;
    this.#codeAt.set(id, Date.now());
    const long = "0f3a9c51d2e84b77a6c0d1f2b3a4958677".slice(0, 32);
    return {
      kind: "made",
      pairing: {
        id,
        shortCode: "K7M49QXT",
        link: `obsidian://itsyncs?server=https%3A%2F%2Fhome.example.net&code=${long}`,
        worksForMinutes: 10,
      },
    };
  }

  pairState(id: string): Promise<Read<PairState>> {
    if (this.#options.pairStateFails === true || !this.#online) {
      return Promise.resolve({ kind: "no-answer" });
    }
    const at = this.#codeAt.get(id) ?? 0;
    const value: PairState =
      Date.now() - at < CONNECTS_AFTER_MS
        ? { kind: "waiting" }
        : { kind: "connected", deviceName: "New phone", progress: { done: 2140, total: 8312 } };
    const facts = this.#snapshot.facts;
    if (
      value.kind === "connected" &&
      facts !== null &&
      !facts.server.devices.some((d) => d.state.device === id)
    ) {
      const device = fakeDevice({ device: id, lag: null }, { name: "New phone", kind: "phone" });
      this.#facts({
        ...facts,
        server: { ...facts.server, devices: [...facts.server.devices, device] },
      });
    }
    return Promise.resolve({ kind: "ok", value });
  }

  /** How often a sign-in was sent, for the tests. */
  signIns = 0;

  async signIn(password: string, second: SecondProof | null = null): Promise<Answer> {
    this.signIns += 1;
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    if (password === "wrong") return refused("wrong-password");
    const facts = admin(this.#firstServer());
    if (!this.#appOn || this.#snapshot.phase === "first-start") {
      this.#set({ phase: "ready", facts });
      return done;
    }
    const refusal = this.#secondRefusal(second);
    if (refusal !== null) return refusal;
    const lost = second?.kind === "recovery-code";
    const account: AccountFacts = {
      codesLeft: FAKE_CODES.length - (lost ? 1 : 0),
      codesTotal: FAKE_CODES.length,
      codesSaved: true,
      authenticator: { on: true, since: FAKE_CLOCK.nowMs - 40 * 86_400_000, proved: true },
    };
    this.#set({ phase: lost ? "lost-authenticator" : "ready", facts: { ...facts, account } });
    return done;
  }

  /** Why a second proof is not taken, as the server would say it. Null: it is right. */
  #secondRefusal(second: SecondProof | null): Answer | null {
    if (second === null) return refused("authenticator-needed");
    if (second.kind === "recovery-code") {
      const known = FAKE_CODES.some((one) => plainCode(one) === plainCode(second.code));
      return known ? null : refused("wrong-code");
    }
    const digits = second.code.replaceAll(/\D/g, "");
    if (digits === FAKE_EARLY_CODE) {
      // The made-up server's clock is ten minutes behind the browser's.
      return { kind: "refused", reason: "other-time", serverTime: Date.now() - 600_000 };
    }
    return digits.length !== 6 || digits === FAKE_WRONG_CODE ? refused("wrong-code") : null;
  }

  /** What the server asks for before the authenticator app is changed. Null: all is given. */
  #changeRefusal(proof: ChangeProof): Answer | null {
    if (!this.#online) return { kind: "no-answer" };
    if (proof.password === "wrong") return refused("wrong-password");
    if (proof.password === null && this.#options.proofOld === true) {
      return refused("reauth-needed");
    }
    const app = this.#snapshot.facts?.account?.authenticator;
    if (app?.on !== true || (app.proved && proof.second === null)) return null;
    return this.#secondRefusal(proof.second);
  }

  #app(on: boolean): void {
    const facts = this.#snapshot.facts ?? admin(this.#firstServer());
    const account = facts.account ?? admin(facts.server).account;
    if (account === null) return;
    this.#appOn = on;
    const authenticator = { on, since: on ? Date.now() : null, proved: on };
    this.#set({ facts: { ...facts, account: { ...account, authenticator } } });
  }

  async setUpAuthenticator(proof: ChangeProof): Promise<SetupAnswer> {
    await this.#wait();
    const refusal = this.#changeRefusal(proof);
    if (refusal !== null && refusal.kind !== "done") return refusal;
    this.#setUp = true;
    return { kind: "made", setup: FAKE_SETUP };
  }

  async turnOnAuthenticator(code: string, password: string | null): Promise<Answer> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    if (password === "wrong") return refused("wrong-password");
    if (!this.#setUp) return refused("no-setup");
    const refusal = this.#secondRefusal({ kind: "authenticator", code });
    if (refusal !== null) return refusal;
    this.#setUp = false;
    this.#app(true);
    return done;
  }

  async turnOffAuthenticator(proof: ChangeProof): Promise<Answer> {
    await this.#wait();
    const refusal = this.#changeRefusal(proof);
    if (refusal !== null) return refusal;
    this.#app(false);
    if (this.#snapshot.phase === "lost-authenticator") this.#set({ phase: "ready" });
    return done;
  }

  settleLostAuthenticator(): void {
    if (this.#snapshot.phase === "lost-authenticator") this.#set({ phase: "ready" });
  }

  // Passkeys. The browser really makes and uses them. The made-up server takes any that it was
  // given before, and checks no signature.

  /** What every answer about passkeys begins with: nobody there, or the answer a test asked for. */
  #passkeyRefusal(): Exclude<Answer, { kind: "done" }> | null {
    const { fail } = this.#options;
    if (fail === "no-answer" || !this.#online) return { kind: "no-answer" };
    if (fail !== null && fail !== undefined) return { kind: "refused", reason: fail.refused };
    if (this.#passkeys === null) return { kind: "refused", reason: "no-such-route" };
    return this.#passkeys.here ? null : { kind: "refused", reason: "no-passkeys-here" };
  }

  #changePasskeys(change: (now: PasskeysFacts) => Partial<PasskeysFacts>): void {
    if (this.#passkeys === null) return;
    this.#passkeys = { ...this.#passkeys, ...change(this.#passkeys) };
    this.#set({});
  }

  async askPasskey(): Promise<PasskeyAsk> {
    await this.#wait();
    const refusal = this.#passkeyRefusal();
    if (refusal !== null) return refusal;
    this.#passkeyAsked = true;
    return {
      kind: "asked",
      options: {
        challenge: randomText(),
        rpId: location.hostname,
        timeout: 300_000,
        userVerification: "required",
        allowCredentials: [],
      },
    };
  }

  /** The number in the list of the passkey that gave this answer, or null. */
  #known(passkey: unknown): string | null {
    const id = (passkey as { id?: unknown } | null)?.id;
    const asked = this.#passkeyAsked;
    this.#passkeyAsked = false;
    return asked && typeof id === "string" ? (this.#credentials.get(id) ?? null) : null;
  }

  #used(id: string): void {
    this.#changePasskeys((now) => ({
      proved: true,
      list: now.list.map((row) => (row.id === id ? { ...row, lastUsedAt: Date.now() } : row)),
    }));
  }

  async signInWithPasskey(passkey: unknown): Promise<Answer> {
    this.signIns += 1;
    await this.#wait();
    const refusal = this.#passkeyRefusal();
    if (refusal !== null) return refusal;
    const id = this.#known(passkey);
    if (id === null) return refused("wrong-passkey");
    // A passkey is both proofs: the app's code is not asked.
    const facts = admin(this.#firstServer());
    const app = this.#appOn ? { on: true, since: FAKE_CLOCK.nowMs, proved: true } : null;
    const account =
      facts.account === null || app === null
        ? facts.account
        : { ...facts.account, authenticator: app };
    this.#snapshot = { ...this.#snapshot, phase: "ready", facts: { ...facts, account } };
    this.#used(id);
    return done;
  }

  async proveWithPasskey(passkey: unknown): Promise<Answer> {
    await this.#wait();
    const refusal = this.#passkeyRefusal();
    if (refusal !== null) return refusal;
    const id = this.#known(passkey);
    if (id === null) return refused("wrong-passkey");
    this.#used(id);
    return done;
  }

  async setUpPasskey(proof: ChangeProof): Promise<PasskeyAsk> {
    await this.#wait();
    const refusal = this.#passkeyRefusal() ?? this.#changeRefusal(proof);
    if (refusal !== null && refusal.kind !== "done") return refusal;
    const now = this.#passkeys;
    if (now === null) return { kind: "refused", reason: "no-such-route" };
    if (now.list.length >= now.most) return { kind: "refused", reason: "too-many-passkeys" };
    this.#setUp = true;
    return {
      kind: "asked",
      options: {
        rp: { name: "ItSyncs", id: location.hostname },
        user: { id: "b2JzaWRvY2tkLWRlbW8", name: "admin", displayName: "ItSyncs admin" },
        challenge: randomText(),
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        timeout: 300_000,
        attestation: "none",
        excludeCredentials: [...this.#credentials.keys()].map((id) => ({
          id,
          type: "public-key",
        })),
        authenticatorSelection: {
          residentKey: "required",
          requireResidentKey: true,
          userVerification: "required",
        },
      },
    };
  }

  #made = 0;

  async addPasskey(passkey: unknown, name: string): Promise<Answer> {
    await this.#wait();
    const refusal = this.#passkeyRefusal();
    if (refusal !== null) return refusal;
    if (!this.#setUp) return refused("no-setup");
    this.#setUp = false;
    const made = passkey as { id?: unknown; response?: { transports?: unknown } } | null;
    if (typeof made?.id !== "string") return refused("wrong-passkey");
    if (this.#credentials.has(made.id)) return refused("passkey-exists");
    const ways = Array.isArray(made.response?.transports) ? made.response.transports : [];
    const securityKey = ways.includes("usb") || ways.includes("nfc");
    const id = `new-${++this.#made}`;
    this.#credentials.set(made.id, id);
    const row: PasskeyFacts = {
      id,
      name,
      addedAt: Date.now(),
      lastUsedAt: null,
      synced: false,
      securityKey,
      address: location.hostname,
      here: true,
    };
    this.#changePasskeys((now) => ({ list: [...now.list, row] }));
    return done;
  }

  async renamePasskey(id: string, name: string): Promise<Answer> {
    await this.#wait();
    const { fail } = this.#options;
    if (fail === "no-answer" || !this.#online) return { kind: "no-answer" };
    if (fail !== null && fail !== undefined) return refused(fail.refused);
    if (this.#passkeys?.list.some((row) => row.id === id) !== true) {
      return refused("unknown-passkey");
    }
    this.#changePasskeys((now) => ({
      list: now.list.map((row) => (row.id === id ? { ...row, name } : row)),
    }));
    return done;
  }

  async removePasskey(id: string, proof: ChangeProof): Promise<Answer> {
    await this.#wait();
    const { fail } = this.#options;
    if (fail === "no-answer") return { kind: "no-answer" };
    if (fail !== null && fail !== undefined) return refused(fail.refused);
    const refusal = this.#changeRefusal(proof);
    if (refusal !== null) return refusal;
    if (this.#passkeys?.list.some((row) => row.id === id) !== true) {
      return refused("unknown-passkey");
    }
    for (const [credential, row] of this.#credentials) {
      if (row === id) this.#credentials.delete(credential);
    }
    this.#changePasskeys((now) => ({ list: now.list.filter((row) => row.id !== id) }));
    return done;
  }

  async setPasswordByPasskey(_password: string): Promise<Answer> {
    await this.#wait();
    const refusal = this.#passkeyRefusal();
    if (refusal !== null) return refusal;
    return this.#passkeys?.proved === true ? done : refused("passkey-needed");
  }

  async signOut(_everywhere: boolean): Promise<Answer> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    if (this.#passkeys !== null) this.#passkeys = { ...this.#passkeys, proved: false };
    this.#set({ phase: "signed-out", facts: null });
    return done;
  }

  async changePassword(current: string, _password: string): Promise<Answer> {
    await this.#wait();
    return current === "wrong" ? refused("wrong-password") : done;
  }

  async newRecoveryCodes(password: string | null): Promise<CodesAnswer> {
    await this.#wait();
    const { fail } = this.#options;
    if (fail === "no-answer" || !this.#online) return { kind: "no-answer" };
    if (password === "wrong") return { kind: "refused", reason: "wrong-password" };
    if (password === null && this.#options.proofOld === true) {
      return { kind: "refused", reason: "reauth-needed" };
    }
    return { kind: "made", codes: FAKE_CODES };
  }

  async confirmRecoveryCodes(code: string): Promise<Answer> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    if (!FAKE_CODES.some((one) => plainCode(one) === plainCode(code))) return refused("wrong-code");
    const facts = this.#snapshot.facts ?? admin(this.#firstServer());
    const account = {
      codesLeft: FAKE_CODES.length,
      codesTotal: FAKE_CODES.length,
      codesSaved: true,
      authenticator: facts.account?.authenticator ?? null,
    };
    const phase = this.#snapshot.phase === "save-codes" ? "ready" : this.#snapshot.phase;
    this.#set({ phase, facts: { ...facts, account } });
    return done;
  }

  async recover(
    code: string,
    _password: string,
    authenticator: string | null = null,
  ): Promise<Answer> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    if (plainCode(code) !== plainCode(FAKE_CODES[0] ?? "")) return refused("wrong-code");
    if (this.#appOn) {
      const second: SecondProof | null =
        authenticator === null ? null : { kind: "authenticator", code: authenticator };
      const refusal = this.#secondRefusal(second);
      if (refusal !== null) return refusal;
    }
    this.#set({ phase: "ready", facts: admin(this.#firstServer()) });
    return done;
  }

  async resetWithServerCode(code: string, _password: string): Promise<Answer> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    if (plainCode(code) === "EXPIRED") return refused("no-code");
    if (plainCode(code).length !== 16) return refused("wrong-code");
    const facts = admin(this.#firstServer());
    const account = {
      codesLeft: 0,
      codesTotal: FAKE_CODES.length,
      codesSaved: false,
      authenticator: { on: false, since: null, proved: false },
    };
    this.#appOn = false;
    // The server's code removes every passkey too.
    this.#credentials.clear();
    if (this.#passkeys !== null) this.#passkeys = { ...this.#passkeys, proved: false, list: [] };
    this.#set({ phase: "save-codes", facts: { ...facts, account } });
    return done;
  }

  async checkCode(code: string): Promise<CodeAnswer> {
    await this.#wait();
    const plain = code.replaceAll(/[\s-]/g, "").toUpperCase();
    if (plain === "EXPIRED") return { kind: "problem", problem: "expired" };
    return plain.length >= 8 ? { kind: "ok" } : { kind: "problem", problem: "wrong" };
  }

  async selfTest(address: string): Promise<Read<SelfTest>> {
    await this.#wait();
    const trimmed = address.trim();
    const candidate =
      trimmed === "" || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    return {
      kind: "ok",
      value: candidate.startsWith("https://")
        ? { reached: true, cause: null }
        : { reached: false, cause: 'The address does not start with "https".' },
    };
  }

  async createAdmin(_password: string, address: string | null = null): Promise<Answer> {
    await this.#wait();
    const { fail } = this.#options;
    if (fail === "no-answer") return { kind: "no-answer" };
    // The setup code was right a step ago, and the server takes it no longer.
    if (fail !== null && fail !== undefined) return refused(fail.refused);
    if (address !== null && address.trim() !== "" && this.#snapshot.facts !== null) {
      const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(address.trim())
        ? address.trim().replace(/\/+$/, "")
        : `https://${address.trim().replace(/\/+$/, "")}`;
      this.#facts({
        ...this.#snapshot.facts,
        settings: { ...this.#snapshot.facts.settings, address: normalized },
      });
    }
    return done;
  }

  async setServerAddress(address: string | null, proof: ChangeProof): Promise<Answer> {
    await this.#wait();
    if (!this.#online) return { kind: "no-answer" };
    if (this.#appOn && proof.second === null) return refused("authenticator-needed");
    const facts = this.#snapshot.facts;
    if (facts === null) return { kind: "no-answer" };
    if (address === null || address.trim() === "") {
      return this.#facts({ ...facts, settings: { ...facts.settings, address: null } });
    }
    const trimmed = address.trim();
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    if (!URL.canParse(candidate)) return refused("bad-server-address");
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(parsed.hostname)) {
      return refused("https-required");
    }
    const normalized = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    return this.#facts({ ...facts, settings: { ...facts.settings, address: normalized } });
  }

  #firstServer(): ServerFacts {
    return { ...(this.#snapshot.facts?.server ?? EMPTY), clock: FAKE_CLOCK };
  }

  #wait(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.#options.latencyMs ?? 0));
  }

  #facts(facts: AdminFacts): Answer {
    this.#set({ facts });
    return done;
  }

  /** The snapshot with what the made-up server says about passkeys now. */
  #told(snapshot: Snapshot): Snapshot {
    const passkeys = this.#passkeys;
    const { passkeysHere: _, ...rest } = snapshot;
    if (passkeys === null) return rest;
    if (snapshot.phase === "signed-out") return { ...rest, passkeysHere: passkeys.here };
    const account = snapshot.facts?.account ?? null;
    if (snapshot.facts === null || account === null) return rest;
    return { ...rest, facts: { ...snapshot.facts, account: { ...account, passkeys } } };
  }

  #set(patch: Partial<Snapshot>): void {
    this.#snapshot = this.#told({ ...this.#snapshot, ...patch });
    for (const listener of this.#listeners) listener();
  }
}

const EMPTY: ServerFacts = {
  clock: FAKE_CLOCK,
  appName: "ItSyncs",
  phase: "serving",
  hold: null,
  devicesWait: false,
  vaults: [],
  devices: [],
  alerts: [],
  holds: [],
  holdWork: {},
  findings: [],
  checks: [],
  severalUsers: false,
};
