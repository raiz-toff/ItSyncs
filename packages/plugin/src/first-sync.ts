/**
 * The first sync, before it starts (specs/005-plugin-safety, part 3): what is only here, only on the
 * server, different or the same, in numbers, and whether the two sides look like one vault at all.
 *
 * Nothing here writes, sends a file, or makes a database. The server's side is one read-only list
 * (`/device/files`). This device's side is Obsidian's own file list, and a file is read only to
 * compare it with a file of the same path and size. The work goes in small steps with a pause
 * between them, so Obsidian stays usable on a large vault, and it ends at once when the person
 * leaves.
 */
import { pathKey } from "@obsidockd/sync-rules";
import {
  type FirstSyncFacts,
  type FirstSyncWarning,
  firstSyncDialog,
  firstSyncOff,
  type NativeDialog,
  type SideCount,
} from "@obsidockd/ui";
import type { ReadProblem, ServerFile } from "./device-reads.js";
import type { OtherSyncFinding } from "./other-sync.js";

export interface LocalFile {
  readonly path: string;
  readonly size: number;
}

export interface CompareInput {
  /** The files of this vault that could sync: what stays on a device is left out already. */
  readonly local: readonly LocalFile[];
  readonly server: readonly ServerFile[];
  /** The content hash of a local file as the server names it, or null when it can't be read. */
  hashOf(path: string): Promise<string | null>;
  /** The largest file this device reads, or null for no limit. */
  readonly ceiling: number | null;
  /** The largest file this device downloads, or null for no limit. */
  readonly limit: number | null;
  /** Whether the path is in a folder this device skips. */
  skipped(path: string): boolean;
  /** Whether this device cannot hold the path at all. */
  cannotHold(path: string): boolean;
  /** Called between small pieces of work. False ends the comparison. */
  step(done: number, total: number): Promise<boolean>;
}

export interface Comparison {
  readonly local: SideCount;
  readonly server: SideCount;
  readonly onlyHere: SideCount;
  readonly onlyServer: SideCount;
  readonly different: SideCount;
  readonly same: SideCount;
  readonly notCompared: number;
  readonly staysOnServer: number;
  readonly staysHere: number;
}

/** A side is "large" from this many files on, for the warning about an empty other side. */
export const LARGE_SIDE = 50;
/** Two sides are compared as vaults when each holds at least this many files. */
export const VAULT_SIZE = 20;
/** Fewer paths in common than this part of the smaller side: they look like two vaults. */
export const COMMON_PART = 0.1;

class Tally {
  files = 0;
  bytes = 0;
  add(size: number): void {
    this.files++;
    this.bytes += size;
  }
  get count(): SideCount {
    return { files: this.files, bytes: this.bytes };
  }
}

/** Compares the two lists. Null when `step` ended it. Files are read one at a time. */
export async function compareSides(input: CompareInput): Promise<Comparison | null> {
  const [local, server, onlyHere, onlyServer, different, same] = [
    new Tally(),
    new Tally(),
    new Tally(),
    new Tally(),
    new Tally(),
    new Tally(),
  ];
  let [notCompared, staysOnServer, staysHere, done] = [0, 0, 0, 0];
  const total = input.local.length + input.server.length;
  const here = new Map<string, LocalFile>();
  for (const file of input.local) {
    if (++done % 500 === 0 && !(await input.step(done, total))) return null;
    if (input.skipped(file.path)) {
      staysHere++;
      continue;
    }
    local.add(file.size);
    here.set(pathKey(file.path), file);
  }
  for (const file of input.server) {
    if (++done % 100 === 0 && !(await input.step(done, total))) return null;
    server.add(file.size);
    if (input.skipped(file.path)) {
      staysOnServer++;
      continue;
    }
    const key = pathKey(file.path);
    const mine = here.get(key);
    if (mine === undefined) {
      const tooLarge = input.limit !== null && file.size > input.limit;
      if (tooLarge || input.cannotHold(file.path)) staysOnServer++;
      else onlyServer.add(file.size);
      continue;
    }
    here.delete(key);
    if (mine.size !== file.size) {
      different.add(mine.size);
      continue;
    }
    if (file.hash === null || (input.ceiling !== null && mine.size > input.ceiling)) {
      notCompared++;
      continue;
    }
    const hash = await input.hashOf(mine.path);
    if (!(await input.step(done, total))) return null;
    if (hash === null) notCompared++;
    else if (hash === file.hash) same.add(mine.size);
    else different.add(mine.size);
  }
  for (const file of here.values()) onlyHere.add(file.size);
  return {
    local: local.count,
    server: server.count,
    onlyHere: onlyHere.count,
    onlyServer: onlyServer.count,
    different: different.count,
    same: same.count,
    notCompared,
    staysOnServer,
    staysHere,
  };
}

/** What must be said strongly before the first sync, or null (specs/005, S12). */
export function warningOf(found: Comparison): FirstSyncWarning | null {
  const [here, there] = [found.local.files, found.server.files];
  if (here === 0 && there >= LARGE_SIDE) return "device-empty";
  if (there === 0 && here >= LARGE_SIDE) return "server-empty";
  if (here < VAULT_SIZE || there < VAULT_SIZE) return null;
  const common = found.same.files + found.different.files + found.notCompared;
  return common < Math.min(here, there) * COMMON_PART ? "different-vaults" : null;
}

type Listed =
  | { readonly ok: true; readonly value: readonly ServerFile[] }
  | { readonly ok: false; readonly problem: ReadProblem };

export interface FirstSyncPorts {
  /** This vault's files that could sync, from Obsidian's own list. */
  localFiles(): readonly LocalFile[];
  /** The server's list, page by page. `seen` is told the count so far. */
  serverFiles(seen: (count: number) => void): Promise<Listed>;
  hashOf(path: string): Promise<string | null>;
  readonly ceiling: number | null;
  readonly limit: number | null;
  skipped(path: string): boolean;
  cannotHold(path: string): boolean;
  /** Gives the app time to draw and to take a key. Resolves a moment later. */
  pause(): Promise<void>;
  nowMs(): number;
  /** The signs of another sync tool now. */
  otherSync(): Promise<readonly OtherSyncFinding[]>;
  readonly serverName: string | null;
  readonly vaultName: string | null;
}

/** The longest this runs without giving the app a moment. */
const WORK_MS = 12;

const NONE: SideCount = { files: 0, bytes: 0 };

/** One look at the two sides, for the third step of connecting. */
export class FirstSyncStep {
  readonly #ports: FirstSyncPorts;
  readonly #changed: () => void;
  #run = 0;
  #state: FirstSyncFacts["state"] = "comparing";
  #progress: FirstSyncFacts["progress"] = null;
  #found: Comparison | null = null;
  #why: FirstSyncFacts["whyNotCompared"] = null;
  #local: SideCount = NONE;
  #understood = false;
  #otherSync: readonly OtherSyncFinding[] = [];
  #otherSyncUnderstood = false;

  constructor(ports: FirstSyncPorts, changed: () => void) {
    this.#ports = ports;
    this.#changed = changed;
  }

  /** The signs of another sync tool the person agreed to, when the first sync starts. */
  get otherSync(): readonly OtherSyncFinding[] {
    return this.#otherSync;
  }

  /** Starts the comparison, or starts it again. An earlier one ends. */
  begin(): void {
    const run = ++this.#run;
    this.#state = "comparing";
    this.#progress = null;
    this.#found = null;
    this.#why = null;
    this.#understood = false;
    void this.#compare(run).catch(() => {
      if (run !== this.#run) return;
      this.#state = "not-compared";
      this.#why = "refused";
      this.#changed();
    });
  }

  /** The person left. Nothing more is read. */
  stop(): void {
    this.#run++;
  }

  async #compare(run: number): Promise<void> {
    const ports = this.#ports;
    this.#otherSync = await ports.otherSync();
    if (run !== this.#run) return;
    const local = ports.localFiles();
    this.#local = {
      files: local.length,
      bytes: local.reduce((sum, file) => sum + file.size, 0),
    };
    this.#changed();
    const listed = await ports.serverFiles((count) => {
      if (run !== this.#run) return;
      this.#progress = { done: count, total: null };
      this.#changed();
    });
    if (run !== this.#run) return;
    if (!listed.ok) {
      this.#state = "not-compared";
      this.#why =
        listed.problem === "not-supported"
          ? "old-server"
          : listed.problem === "offline"
            ? "offline"
            : "refused";
      this.#changed();
      return;
    }
    let rested = ports.nowMs();
    let drawn = 0;
    const found = await compareSides({
      local,
      server: listed.value,
      hashOf: (path) => ports.hashOf(path),
      ceiling: ports.ceiling,
      limit: ports.limit,
      skipped: (path) => ports.skipped(path),
      cannotHold: (path) => ports.cannotHold(path),
      step: async (done, total) => {
        if (run !== this.#run) return false;
        if (ports.nowMs() - rested < WORK_MS) return true;
        this.#progress = { done, total };
        // The numbers move a few times a second, not at every file.
        if (ports.nowMs() - drawn >= 200) {
          drawn = ports.nowMs();
          this.#changed();
        }
        await ports.pause();
        rested = ports.nowMs();
        return run === this.#run;
      },
    });
    if (found === null || run !== this.#run) return;
    this.#found = found;
    this.#state = "compared";
    this.#progress = null;
    this.#changed();
  }

  facts(): FirstSyncFacts {
    const found = this.#found;
    return {
      serverName: this.#ports.serverName,
      vaultName: this.#ports.vaultName,
      state: this.#state,
      progress: this.#progress,
      local: found?.local ?? this.#local,
      server: found?.server ?? null,
      onlyHere: found?.onlyHere ?? NONE,
      onlyServer: found?.onlyServer ?? NONE,
      different: found?.different ?? NONE,
      same: found?.same ?? NONE,
      notCompared: found?.notCompared ?? 0,
      staysOnServer: found?.staysOnServer ?? 0,
      staysHere: found?.staysHere ?? 0,
      whyNotCompared: this.#why,
      warning: found === null ? null : warningOf(found),
      understood: this.#understood,
      otherSync: this.#otherSync,
      otherSyncUnderstood: this.#otherSyncUnderstood,
    };
  }

  dialog(): NativeDialog {
    return firstSyncDialog(this.facts());
  }

  /** Whether "Start first sync" may be taken now. */
  ready(): boolean {
    return firstSyncOff(this.facts()) === null;
  }

  /** True when the action is one of this step. */
  act(kind: string): boolean {
    switch (kind) {
      case "first-sync-understand":
        this.#understood = !this.#understood;
        return true;
      case "other-sync-understand":
        this.#otherSyncUnderstood = !this.#otherSyncUnderstood;
        return true;
      case "first-sync-again":
        this.begin();
        return true;
      default:
        return false;
    }
  }
}
