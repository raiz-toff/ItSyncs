/** Puts the parts together: storage, machine, HTTP, live sockets and the control socket. */
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { defaultVersionRegistry, type MergePolicy, type VaultId } from "@obsidockd/protocol";
import type {
  DeleteGuardPort,
  ServerInput,
  ServerMachineConfig,
  ServerPhase,
} from "@obsidockd/server-core";
import { renamedMessage } from "@obsidockd/server-store";
import { AdminApi } from "./admin/api.js";
import type { DataHook } from "./admin/owner-pages.js";
import type { ScryptCost } from "./admin/passwords.js";
import { WebFiles } from "./admin/web-files.js";
import { type AppConfig, basePathOf, isVaultName } from "./config.js";
import { ControlServer } from "./control.js";
import { adminDataOf } from "./data-safety.js";
import { type Delivered, type DriverPorts, ServerDriver } from "./driver.js";
import { GroupCommit } from "./group-commit.js";
import { ANSWER_TIMEOUT_MS, HttpEdge } from "./http/edge.js";
import {
  addressKey,
  CONNECTIONS_PER_ADDRESS,
  DOWNLOAD_MANY_BYTES,
  DOWNLOAD_MANY_CONTENTS,
  INLINE_CONTENT_BYTES,
  INLINE_REQUEST_BYTES,
  InFlight,
} from "./http/limits.js";
import { isListed, plainAddress, withoutBase } from "./http/origin.js";
import { refuse } from "./http/reply.js";
import { LiveSockets, liveConnection } from "./live.js";
import { errorFields, type Logger } from "./log.js";
import { DeviceNaming } from "./naming.js";
import { OwnerCalls, SETUP_FIRST } from "./owner-calls.js";
import { PairingCodes } from "./pairing.js";
import { type ServerRules, serverRules } from "./rules.js";
import { serverEnv } from "./runtime-ports.js";
import { DailyDeleteGuard, OpaqueMerge, RecordedAlerts } from "./standins.js";
import { openVaults, type Storage } from "./storage.js";
import { UpdateCheck, type UpdateCheckOptions } from "./update-check.js";

export const CHUNK_SIZE = 512 * 1024;
export const RETENTION_INTERVAL_MS = 60 * 60 * 1000;
export const DEVICE_STATE_INTERVAL_MS = 15 * 60 * 1000;
/** The same device and reason is told to the owner once in this time. */
const UPLOAD_ALERT_MS = 10 * 60 * 1000;
/** How long running work has to finish after a stop is asked for. Compose waits 30 seconds. */
export const STOP_GRACE_MS = 10_000;
/** How long the last effect has to end after that. */
const STOP_LIMIT_MS = 10_000;

export interface AppOptions {
  readonly config: AppConfig;
  readonly storage: Storage;
  readonly log: Logger;
  /** Called when the server crashed. The process must then end (rule M6). */
  readonly onCrash: () => void;
  readonly nowMs?: () => number;
  readonly stopGraceMs?: number;
  readonly loginTimeoutMs?: number;
  readonly pingIntervalMs?: number;
  readonly chunkSize?: number;
  readonly queueLimit?: number;
  readonly guard?: DeleteGuardPort;
  readonly merge?: MergePolicy;
  /** Other path rules than the server's own. Only a test of an older server gives them. */
  readonly rules?: ServerRules;
  /** What one check of the admin's password costs. A test makes it cheap. */
  readonly scryptCost?: ScryptCost;
  /** Backup and export for the admin page (spec 003, spec 007). */
  readonly adminData?: DataHook | null;
  /** For tests of the update check: who is asked, when, and with which random spread. */
  readonly updateCheck?: Pick<UpdateCheckOptions, "transport" | "timers" | "random">;
}

export class App {
  readonly driver: ServerDriver;
  readonly edge: HttpEdge;
  readonly live: LiveSockets;
  readonly codes: PairingCodes;
  readonly admin: AdminApi | null;
  /** Null: this server has no admin page, so nobody could be told about a newer version. */
  readonly updates: UpdateCheck | null;
  readonly #options: AppOptions;
  readonly #liveConfig: AppConfig;
  readonly #openedVaults = new Set<VaultId>();
  readonly #waitsForAdmin: () => boolean;
  readonly #control: ControlServer;
  readonly #http: http.Server;
  readonly #alerts: RecordedAlerts;
  /** Resolves once startup has ended, with the server serving or holding sync. */
  readonly #settled: Promise<void>;
  #nowSettled: () => void = () => {};
  /** The moves of files that share a name, one run after the other. */
  #renaming: Promise<void> = Promise.resolve();
  #stopping: Promise<void> | null = null;

  constructor(options: AppOptions) {
    this.#options = options;
    const { config, storage, log } = options;
    const chunkSize = options.chunkSize ?? CHUNK_SIZE;
    const { records } = storage;
    const nowMs = options.nowMs ?? Date.now;
    this.codes = new PairingCodes(nowMs, records);
    const alerts = new RecordedAlerts(log, records, nowMs);
    this.#alerts = alerts;
    this.#settled = new Promise((resolve) => {
      this.#nowSettled = resolve;
    });
    storage.watchProblems((problem) => {
      // A plain-file step that failed is the core's own alert.
      if (problem.kind === "plain-file") log.warn("plain-file-problem", { vault: problem.vault });
      else if (problem.kind === "name-not-held") {
        const { vault, path, because } = problem;
        alerts.alert({
          kind: "name-not-on-server-disk",
          vault,
          path,
          message: `${because} The server keeps the file and its whole history in its own store, and every device that can hold the name syncs it as usual. Only the copy among the plain files in the server's data folder is left out. Nothing was lost. Rename the file on a device if you want it there too.`,
        });
      } else {
        const kind = problem.kind === "blob-missing" ? "content-missing" : "content-damaged";
        alerts.alert({ kind, vault: problem.vault, hash: problem.hash });
      }
    });
    const refusedAtMs = new Map<string, number>();
    const machine: ServerMachineConfig = {
      ...(options.rules ?? serverRules()),
      versions: defaultVersionRegistry(),
      cryptoPort: storage.crypto,
      liveUpdateConnection: liveConnection,
      chunkSize,
      inlineContent: {
        maxContentBytes: INLINE_CONTENT_BYTES,
        maxRequestBytes: INLINE_REQUEST_BYTES,
      },
      downloadMany: { maxContents: DOWNLOAD_MANY_CONTENTS, maxBytes: DOWNLOAD_MANY_BYTES },
      retentionIntervalMs: RETENTION_INTERVAL_MS,
      deviceStateIntervalMs: DEVICE_STATE_INTERVAL_MS,
    };
    const ports: DriverPorts = {
      store: storage.store,
      retention: storage.retention,
      evidence: {
        startupCheck: async () => {
          const report = await storage.evidence.startupCheck();
          if (report.kind === "journal-behind") alerts.alert({ kind: "restore-detected" });
          return report;
        },
        recordServed: (state) => storage.evidence.recordServed(state),
        acceptJournal: (state) => storage.evidence.acceptJournal(state),
        adoptVolume: () => storage.evidence.adoptVolume(),
      },
      auth: storage.tokens,
      guard: options.guard ?? new DailyDeleteGuard(nowMs, records ?? undefined),
      merge: options.merge ?? new OpaqueMerge(),
      alerts,
    };
    const deliver = (message: Delivered): void => {
      if (message.to === "live-update") this.live.deliver(message.connection, message.hint);
      else this.edge.deliver(message);
    };
    // Commits of a large push are flushed together, where the storage can (group-commit.ts).
    const group =
      storage.grouping === undefined
        ? null
        : new GroupCommit({
            store: storage.grouping,
            evidence: ports.evidence,
            deliver,
            wake: () => this.driver.wakeIdleWork(),
            onGroup: (commits) => log.debug("commits-grouped", { count: commits }),
          });
    this.driver = new ServerDriver({
      config: machine,
      ports: group === null ? ports : group.ports(ports),
      env: serverEnv,
      send: group === null ? deliver : (message) => group.send(message),
      ...(group === null
        ? {}
        : {
            onLaneInput: (input: ServerInput) => group.laneInput(input),
            idleWork: () => group.idleWork(),
          }),
      onPhase: (phase) => this.#sayPhase(phase),
      onCrash: (cause, effect) => {
        log.error("crashed", { ...errorFields(cause), ...(effect === null ? {} : { effect }) });
        options.onCrash();
      },
      ...(options.queueLimit === undefined ? {} : { queueLimit: options.queueLimit }),
    });
    const driver = (): ServerDriver => this.driver;
    const adminRecords = storage.admin?.records ?? null;
    const effectiveStore = group === null ? ports.store : group.ports(ports).store;
    for (const vault of config.vaults) this.#openedVaults.add(vault);
    for (const created of adminRecords?.createdVaults() ?? []) {
      if (isVaultName(created)) this.#openedVaults.add(created);
    }
    const isVaultUntouched = (vault: VaultId): boolean => {
      const hasDevice = storage.tokens.list().some((row) => row.vault === vault && !row.removed);
      if (hasDevice) return false;
      const summary = storage.overview?.summary(vault);
      if (summary !== undefined) {
        return summary.files === 0 && summary.revisions === 0 && summary.pendingPlainChanges === 0;
      }
      return true;
    };
    const activeVaults = (): readonly VaultId[] => {
      const out: VaultId[] = [];
      const retired =
        config.vaultsExplicit === true ? null : (adminRecords?.retiredDefaultVault() ?? null);
      const add = (vault: VaultId): void => {
        if (retired === vault && vault === "notes" && isVaultUntouched(vault)) return;
        if (!out.includes(vault)) out.push(vault);
      };
      for (const vault of config.vaults) add(vault);
      for (const vault of this.#openedVaults) add(vault);
      for (const created of adminRecords?.createdVaults() ?? []) {
        if (isVaultName(created) && this.#openedVaults.has(created)) add(created);
      }
      return out.length === 0 ? config.vaults : out;
    };
    const effectivePublicUrl = (): string | null => {
      const saved = adminRecords?.publicUrl() ?? null;
      return saved ?? config.publicUrl;
    };
    const liveConfig: AppConfig = Object.defineProperties(
      { ...config },
      {
        vaults: { get: activeVaults, enumerable: true },
        publicUrl: { get: effectivePublicUrl, enumerable: true },
        basePath: {
          get: () => {
            const url = effectivePublicUrl();
            if (url === null) return "/";
            try {
              return basePathOf(url);
            } catch {
              return config.basePath;
            }
          },
          enumerable: true,
        },
      },
    );
    this.#liveConfig = liveConfig;
    const openVault = async (vault: VaultId): Promise<boolean> => {
      const done = await this.driver.whenIdle(async () => {
        await openVaults(effectiveStore, [vault]);
        return true;
      });
      if (done !== true) return false;
      this.#openedVaults.add(vault);
      this.driver.noteVault(vault);
      storage.admin?.journal.search(vault, "", null, 1).catch((cause: unknown) => {
        log.error("search-index-failed", errorFields(cause));
      });
      return true;
    };
    // Constitution, Principle IX: until there is an admin, nothing but the first start.
    this.#waitsForAdmin = () =>
      this.admin !== null && !config.withoutAdmin && !this.admin.hasAdmin();
    const waitsForAdmin = this.#waitsForAdmin;
    const calls = new OwnerCalls({
      config: liveConfig,
      driver,
      tokens: storage.tokens,
      codes: this.codes,
      endDevice: (device) => {
        this.live.endDevice(device);
        storage.uploads?.forget(device);
      },
      waitsForAdmin,
      log,
    });
    this.updates =
      storage.admin === null || storage.overview === null
        ? null
        : new UpdateCheck({
            current: versionOf(),
            allowed: config.updateCheck,
            url: config.updateCheckTestUrl,
            records: storage.admin.records,
            hasAdmin: () => this.admin?.hasAdmin() ?? false,
            log,
            nowMs,
            ...options.updateCheck,
          });
    this.admin =
      storage.admin === null || storage.overview === null
        ? null
        : new AdminApi({
            config: liveConfig,
            driver,
            tokens: storage.tokens,
            codes: this.codes,
            calls,
            records: storage.admin.records,
            overview: storage.overview,
            journal: storage.admin.journal,
            version: versionOf(),
            log,
            nowMs,
            openVault,
            allVaultIds: () => new Set<string>([...this.#openedVaults, ...config.vaults]),
            isVaultUntouched,
            onReset: (cause) => alerts.alert({ kind: "password-reset", cause }),
            onAuthenticator: (change) => alerts.alert(change),
            onPasskey: (change) => alerts.alert(change),
            updates: this.updates,
            ...(options.scryptCost === undefined ? {} : { scryptCost: options.scryptCost }),
            // The page's backup and export are the data-safety functions of this server's storage.
            data:
              options.adminData !== undefined
                ? options.adminData
                : storage.data === undefined
                  ? null
                  : adminDataOf(storage.data, nowMs),
          });
    const offered = this.admin !== null || storage.adminProblem !== null;
    const web = offered ? WebFiles.read(config.webDir) : null;
    if (offered && web === null) log.warn("admin-page-missing");
    this.edge = new HttpEdge({
      config: liveConfig,
      chunkSize,
      driver,
      tokens: storage.tokens,
      codes: this.codes,
      naming: new DeviceNaming(storage.tokens, () => storage.admin?.records ?? null),
      uploads: storage.uploads,
      onUploadRefused: (device, vault, reason) => {
        const name = `${device} ${reason}`;
        const now = nowMs();
        if (now - (refusedAtMs.get(name) ?? Number.NEGATIVE_INFINITY) < UPLOAD_ALERT_MS) return;
        refusedAtMs.set(name, now);
        alerts.alert({ kind: "upload-refused", vault, device, reason });
      },
      admin: offered ? { api: this.admin, problem: storage.adminProblem, web } : null,
      waitsForAdmin,
      device: {
        journal: storage.admin?.journal ?? null,
        records: storage.admin?.records ?? null,
        devicesSuspended: () => storage.overview?.devicesSuspended() ?? false,
      },
      log,
      nowMs,
    });
    this.live = new LiveSockets({
      auth: storage.tokens,
      originOf: (request) => this.edge.originOf(request),
      gate: (request, origin) => this.edge.syncGate(request, origin),
      anonymous: this.edge.anonymous,
      log,
      ...(options.loginTimeoutMs === undefined ? {} : { loginTimeoutMs: options.loginTimeoutMs }),
      ...(options.pingIntervalMs === undefined ? {} : { pingIntervalMs: options.pingIntervalMs }),
    });
    this.#control = new ControlServer({
      config: liveConfig,
      driver,
      tokens: storage.tokens,
      calls,
      overview: storage.overview,
      adminState: () => {
        if (!offered) return {};
        const hasAdmin = this.admin?.hasAdmin() ?? false;
        return {
          admin: storage.adminProblem ?? (hasAdmin ? "ready" : "first-start"),
          sync: waitsForAdmin() ? SETUP_FIRST : "open",
          ...(config.withoutAdmin && !hasAdmin ? { withoutAdmin: true } : {}),
        };
      },
      setupCode: () => this.admin?.setupCode() ?? null,
      resetCode: () => {
        if (this.admin === null) return storage.adminProblem ?? "no-admin-page";
        return this.admin.makeServerCode() ?? "first-start";
      },
      log,
      data: storage.data ?? null,
    });
    this.#http = http.createServer({
      maxHeaderSize: 8 * 1024,
      headersTimeout: 15_000,
      requestTimeout: 120_000,
      keepAliveTimeout: 65_000,
      connectionsCheckingInterval: 5_000,
    });
    this.#http.maxConnections = 2_048;
    // A connection on which nothing moves at all ends, so an answer nobody reads is not kept.
    this.#http.setTimeout(ANSWER_TIMEOUT_MS + 30_000);
    const connections = new InFlight();
    this.#http.on("connection", (socket) => {
      const address = plainAddress(socket.remoteAddress ?? "");
      // A proxy carries everybody's connections.
      if (isListed(config.trustedProxies, address)) return;
      const key = addressKey(address);
      if (!connections.take(key, CONNECTIONS_PER_ADDRESS)) {
        socket.destroy();
        return;
      }
      socket.once("close", () => connections.give(key));
    });
    const onRequest = (request: http.IncomingMessage, response: http.ServerResponse): void => {
      response.on("error", () => {});
      request.url = withoutBase(request.url ?? "", liveConfig.basePath);
      this.edge.handle(request, response).catch((cause: unknown) => {
        log.error("request-failed", errorFields(cause));
        refuse(request, response, 500, "internal").catch(() => response.destroy());
      });
    };
    this.#http.on("request", onRequest);
    // The edge tells a client that waits for leave to send its body when it may.
    this.#http.on("checkContinue", onRequest);
    this.#http.on("upgrade", (request, socket, head) => {
      request.url = withoutBase(request.url ?? "", liveConfig.basePath);
      this.live.upgrade(request, socket, head);
    });
  }

  /** What was found, once the disk is checked and the server serves or holds sync. */
  #sayPhase(phase: ServerPhase): void {
    const { storage, log } = this.#options;
    const config = this.#liveConfig;
    if (phase.kind === "held") log.error("sync-held", { result: phase.reason });
    if (phase.kind === "held" || phase.kind === "serving") this.#nowSettled();
    if (phase.kind !== "serving") return;
    this.#renaming = this.#renaming.then(() => this.#renameSameNames());
    for (const vault of config.vaults) {
      const found = storage.overview?.summary(vault);
      if (found === undefined) continue;
      log.info("vault-ready", {
        vault,
        files: found.files,
        revisions: found.revisions,
        bytes: found.contentBytes,
        pending: found.pendingPlainChanges,
        findings: found.openFindings,
        holds: found.openHolds,
      });
    }
    log.info("serving");
    // So that the first search finds its index made.
    const journal = storage.admin?.journal;
    for (const vault of config.vaults) {
      journal?.search(vault, "", null, 1).catch((cause: unknown) => {
        log.error("search-index-failed", errorFields(cause));
      });
    }
  }

  /**
   * Gives each file that shares its name with an older file the free name the conversion planned
   * (spec 004, rule 13). The move is an ordinary change of the journal, so every device sees a
   * rename, and the owner is told which two files they were. A move that cannot be made now waits
   * for the next time the server serves. Nothing is merged, dropped or renamed unseen.
   */
  async #renameSameNames(): Promise<void> {
    const { storage, log } = this.#options;
    const names = storage.names;
    if (names === undefined) return;
    try {
      for (const clash of names.waiting()) {
        const { vault, from, to, keeps } = clash;
        if (clash.state === "gone") {
          // Deleted or renamed by its owner meanwhile: the two names are apart without a move.
          names.end(clash, null);
          log.info("same-name-ended", { vault });
          continue;
        }
        if (clash.state === "waiting") {
          const result = await this.driver.webChange({
            origin: "api",
            action: "move",
            vault,
            path: from,
            base: clash.latest,
            toPath: to,
          });
          const said =
            result === null
              ? "not-started"
              : result.kind === "done"
                ? `${result.outcome}`
                : result.reason;
          if (said !== "committed") {
            log.warn("same-name-waits", { vault, result: said });
            this.#alerts.alert({
              kind: "same-name-waiting",
              vault,
              kept: keeps,
              path: from,
              to,
              result: said,
              message: `In the vault "${vault}" the files "${keeps}" and "${from}" have names that now count as one name. The server could not rename the second to "${to}" yet (${said}). Both files are kept as they are, and the server tries again when it next starts. You can also rename either file yourself.`,
            });
            continue;
          }
        }
        names.end(clash, {
          kind: "same-name-renamed",
          vault,
          kept: keeps,
          from,
          to,
          message: renamedMessage(vault, keeps, from, to),
        });
        log.warn("owner-alert", { alert: "same-name-renamed", vault });
      }
    } catch (cause) {
      log.error("same-name-failed", errorFields(cause));
    }
  }

  /** Starts the machine, then listens. Resolves with the port in use. */
  async start(): Promise<number> {
    const { config, storage, log } = this.#options;
    const boot = await storage.store.loadBoot();
    for (const v of boot.vaults) this.#openedVaults.add(v.vaultId);
    const toOpen = [...new Set<VaultId>([...config.vaults, ...this.#openedVaults])];
    await openVaults(storage.store, toOpen);
    this.driver.start();
    if ((storage.names?.waiting().length ?? 0) > 0) {
      // No device is let in before the files that share a name are apart again.
      await this.#settled;
      await this.#renaming;
    }
    await this.#control.listen();
    await new Promise<void>((resolve, reject) => {
      this.#http.once("error", reject);
      this.#http.listen(config.port, config.host, () => {
        this.#http.removeListener("error", reject);
        resolve();
      });
    });
    const { port } = this.#http.address() as AddressInfo;
    log.info("listening", { port });
    this.admin?.saySetupCode();
    // Only the time of the first check is set here. Nothing is asked before it.
    this.updates?.start();
    if (this.#waitsForAdmin()) log.warn("sync-waits-for-first-start");
    else if (this.admin?.hasAdmin() === false) log.warn("runs-without-admin");
    return port;
  }

  /** Stops once, however often it is asked. */
  stop(): Promise<void> {
    this.#stopping ??= this.#stop();
    return this.#stopping;
  }

  async #stop(): Promise<void> {
    const { log, storage } = this.#options;
    log.info("stopping");
    this.updates?.stop();
    this.edge.beginClose();
    const closed = new Promise<void>((resolve) => this.#http.close(() => resolve()));
    const control = this.#control.close();
    this.live.close();
    const ended = await within(
      this.driver.stop(this.#options.stopGraceMs ?? STOP_GRACE_MS),
      (this.#options.stopGraceMs ?? STOP_GRACE_MS) + STOP_LIMIT_MS,
    );
    if (!ended) log.error("stop-timed-out");
    this.edge.endExchanges();
    // A password in hand is checked to its end, and then finds nothing to write to but a closing edge.
    if (this.admin !== null) await within(this.admin.idle(), STOP_LIMIT_MS);
    // Answers already written leave before their connections end.
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.#http.closeIdleConnections();
    await within(closed, 1_000);
    this.#http.closeAllConnections();
    await Promise.all([closed, control]);
    if (ended) await storage.close();
    log.info("stopped");
  }
}

function versionOf(): string {
  const manifest = new URL("../../package.json", import.meta.url);
  return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
}

async function within(work: Promise<unknown>, limitMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), limitMs);
  });
  const done = await Promise.race([work.then(() => true), late]);
  clearTimeout(timer);
  return done;
}
