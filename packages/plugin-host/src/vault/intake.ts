/**
 * The intake of vault events (A3, A5, A6).
 *
 * Events are collected until the current JavaScript task ends, put into the form the core expects,
 * and then decided one by one, each from the file's state at that moment and never while the
 * adapter is in the middle of a change. What is left reaches the core in arrival order.
 */
import type { ContentHash, PathPolicy, VaultEvent, VaultPath } from "@obsidockd/protocol";
import type { ObsidianAssumptions } from "../assumptions.js";
import type { HostClock, HostLog } from "../ports.js";
import type { VaultAdapter } from "./adapter.js";
import type { IoEvent, VaultIo } from "./io.js";
import { below, isHidden, vaultPathOf } from "./path-index.js";

export interface IntakeOptions {
  readonly io: VaultIo;
  readonly adapter: VaultAdapter;
  readonly paths: PathPolicy;
  readonly clock: HostClock;
  readonly log: HostLog;
  readonly assumptions: ObsidianAssumptions;
  readonly deliver: (event: VaultEvent) => void;
  /** A delete was not passed on, so only a scan can tell the core that the file is absent. */
  readonly scanWanted: () => void;
}

interface Shaped {
  readonly event: VaultEvent;
  readonly folder: boolean;
  /** For a delete or rename: whether the path was listed before the event. */
  readonly known: boolean;
}

function mtimeOf(mtime: number): number {
  return Number.isFinite(mtime) ? Math.max(0, Math.trunc(mtime)) : 0;
}

/** Whether a folder's rename already says that this file moved. */
function implied(file: VaultEvent, folder: VaultEvent): boolean {
  if (file.kind !== "rename" || folder.kind !== "rename") return false;
  if (!below(folder.path, file.path)) return false;
  return file.toPath === `${folder.toPath}${file.path.slice(folder.path.length)}`;
}

export class Intake {
  readonly #options: IntakeOptions;
  #unsubscribe: (() => void) | null = null;
  #buffer: Shaped[] = [];
  #timer: unknown = null;
  #decided: Promise<void> = Promise.resolve();
  /** Counts the starts of the machine. What an earlier one left waiting is dropped. */
  #start = 0;
  #open = false;
  /** Who waits for the next flush. */
  #waiting: (() => void)[] = [];

  constructor(options: IntakeOptions) {
    this.#options = options;
  }

  subscribe(): void {
    if (this.#unsubscribe !== null) return;
    this.#unsubscribe = this.#options.io.subscribe((event) => this.#arrived(event));
  }

  /** Events from now on reach the machine. */
  begin(): void {
    this.drop();
    this.#open = true;
  }

  /** The machine is gone: every event on its way is lost, as a crash loses it. */
  drop(): void {
    this.#start++;
    this.#open = false;
    this.#buffer = [];
    if (this.#timer !== null) this.#options.clock.clearTimer(this.#timer);
    this.#timer = null;
    this.#release();
  }

  close(): void {
    this.drop();
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  /** Resolves once every event that has arrived was decided. */
  settled(): Promise<void> {
    return this.#decided;
  }

  /**
   * Resolves once every event that has arrived by now was decided and handed over. With `turn`, also
   * those the platform raises before its next task. It waits for no later event, so it always ends.
   */
  async caughtUp(turn: boolean): Promise<void> {
    if (turn && this.#open) this.#flushSoon();
    if (this.#timer !== null) {
      await new Promise<void>((resolve) => {
        this.#waiting.push(resolve);
      });
    }
    await this.#decided;
  }

  // Arrival: synchronous, in the platform's order.

  #arrived(event: IoEvent): void {
    const change = this.#options.adapter.index.note(event);
    if (!this.#open) return;
    for (const shaped of this.#shape(event, change.left, change.known)) {
      this.#buffer.push(shaped);
    }
    if (this.#buffer.length > 0) this.#flushSoon();
  }

  #flushSoon(): void {
    if (this.#timer !== null) return;
    this.#timer = this.#options.clock.setTimer(() => {
      this.#timer = null;
      this.#flush();
      this.#release();
    }, 0);
  }

  #release(): void {
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const resolve of waiting) resolve();
  }

  /** The event in the core's terms: NFC, visible paths, and files in place of a deleted folder. */
  #shape(event: IoEvent, left: readonly VaultPath[], known: boolean): Shaped[] {
    const modifiedMs = mtimeOf(event.mtime);
    const gone = (path: VaultPath, was: boolean): Shaped => ({
      event: { kind: "delete", path, modifiedMs },
      folder: false,
      known: was,
    });
    const path = vaultPathOf(event.path);
    if (event.kind !== "rename") {
      if (path === null) return this.#unusable();
      if (isHidden(path)) return [];
      if (event.folder) return event.kind === "delete" ? left.map((file) => gone(file, true)) : [];
      if (event.kind === "delete") return [gone(path, known)];
      return [{ event: { kind: event.kind, path, modifiedMs }, folder: false, known: true }];
    }
    const toPath = vaultPathOf(event.toPath);
    if (path === null && toPath === null) return this.#unusable();
    const leaves = toPath === null || isHidden(toPath);
    const arrives = path === null || isHidden(path);
    if (leaves && arrives) return [];
    if (leaves) {
      return event.folder ? left.map((file) => gone(file, true)) : [gone(path as VaultPath, known)];
    }
    if (arrives) {
      // A folder that becomes visible has no files in the index. The scan finds them.
      if (event.folder) this.#options.scanWanted();
      return event.folder
        ? []
        : [{ event: { kind: "create", path: toPath, modifiedMs }, folder: false, known: true }];
    }
    if (event.folder) {
      // An empty folder's rename moves no file.
      if (!known) return [];
      for (const file of left) this.#buffer.push(gone(file, true));
    }
    if (path === toPath) return [];
    return [
      {
        event: { kind: "rename", path, toPath, modifiedMs },
        folder: event.folder,
        known: true,
      },
    ];
  }

  #unusable(): Shaped[] {
    this.#options.log.write("event-path-unusable");
    return [];
  }

  // Deciding: after the task, one event at a time.

  #flush(): void {
    const batch = this.#buffer;
    this.#buffer = [];
    const folders = batch.filter((shaped) => shaped.folder);
    const start = this.#start;
    const deleted = new Set<string>();
    for (const shaped of batch) {
      const { event } = shaped;
      if (!shaped.folder && folders.some((folder) => implied(event, folder.event))) continue;
      if (event.kind === "delete") {
        // A folder's expansion and the platform's own event for the file are one delete.
        if (deleted.has(event.path)) continue;
        deleted.add(event.path);
      } else {
        deleted.delete(event.kind === "rename" ? event.toPath : event.path);
      }
      this.#decided = this.#decided.then(() =>
        this.#options.adapter.whenIdle(() => this.#decide(shaped, start)),
      );
    }
  }

  async #decide(shaped: Shaped, start: number): Promise<void> {
    if (start !== this.#start) return;
    const { event } = shaped;
    const { adapter, assumptions, log } = this.#options;
    adapter.touched(event.path);
    if (event.kind === "rename") adapter.touched(event.toPath);
    if (event.kind === "delete") {
      if (assumptions.deletesAreUntrusted) {
        log.write("delete-dropped");
        this.#options.scanWanted();
        return;
      }
      if (assumptions.deleteOfUnseenPathIsNotReal && !shaped.known) {
        log.write("delete-dropped");
        return;
      }
    }
    if (await this.#isEcho(event)) {
      log.write("echo-dropped");
      return;
    }
    if (start !== this.#start) return;
    this.#endEchoes(shaped);
    this.#options.deliver(event);
  }

  /** Rule 7, from the file's state now. */
  async #isEcho(event: VaultEvent): Promise<boolean> {
    const { adapter } = this.#options;
    const { echoes } = adapter;
    const holds = async (path: VaultPath, hash: ContentHash): Promise<boolean> =>
      (await adapter.hashNow(path)) === hash;
    switch (event.kind) {
      case "create":
      case "modify": {
        const hash = echoes.writes.hashFor(event.path);
        if (hash === null || !(await holds(event.path, hash))) return false;
        echoes.writes.use(event.path);
        return true;
      }
      case "delete": {
        const hash = echoes.replaced.hashFor(event.path);
        if (hash === null || !(await holds(event.path, hash))) return false;
        echoes.replaced.use(event.path);
        return true;
      }
      case "rename": {
        const hash = echoes.renamed(event.path, event.toPath);
        if (hash === null) return false;
        if ((await adapter.hashNow(event.path)) !== null) return false;
        if (!(await holds(event.toPath, hash))) return false;
        echoes.useRename(event.path, event.toPath);
        return true;
      }
    }
  }

  /** Any event that reaches the core ends the pending echo of every path it names. */
  #endEchoes(shaped: Shaped): void {
    const { event } = shaped;
    const { echoes } = this.#options.adapter;
    echoes.end(event.path);
    if (event.kind === "rename") echoes.end(event.toPath);
    if (!shaped.folder || event.kind !== "rename") return;
    for (const path of echoes.paths()) {
      if (below(event.path, path) || below(event.toPath, path)) echoes.end(path);
    }
  }
}
