/**
 * The plugin-e2e kill test on the fake clock: the same two users, the same acts and the same kinds of
 * kill, but every run of a seed is the same run. A kill can be moved to any point of its window, one
 * point after another, to search a schedule for a loss (FR-125, Principle I).
 */
import { createHash } from "node:crypto";
import type { DeviceStore } from "@obsidockd/protocol";
import type { TestDevice, TestStorage } from "./test-device.js";
import { VAULT } from "./test-server.js";
import { World } from "./world.js";

const NEVER = new Promise<never>(() => {});
/** Longer than the gap the host takes for a suspension (`GAP_MS`). */
const SUSPENDED_MS = 15_000;

export interface StormOptions {
  readonly seed: number;
  readonly kills: number;
  /** Moves the point of one kill: the vault's change, the store's write, or the moment, in ms. */
  readonly sweep?: { readonly kill: number; readonly point: number; readonly tear?: number | null };
  /** One kind alone: 0 server, 3 moment, 5 store, 7 vault, 9 disk or network. */
  readonly only?: number;
  readonly checkEvery?: number;
  /**
   * How the server's death shows: answers that never come back, or, with "full", a server whose disk
   * guard refuses new content for the window, as when its disk is nearly full.
   */
  readonly serverDeath?: "lose-answer" | "full";
  /** A durable store for each device in place of the in-memory one, such as the real plugin store. */
  readonly storage?: (name: string) => StormStorage;
  /** Waits for what needs no time, where the storage takes several turns. */
  readonly idle?: (storages: readonly StormStorage[]) => () => Promise<void>;
  /**
   * Each act waits for the next read or change a host makes, and falls right before it, as a save can
   * fall between a host's look and its change. On the fake clock acts otherwise fall between steps.
   */
  readonly inCalls?: boolean;
  /**
   * The operating system suspends everything for longer than the host's gap after one act in about so
   * many, as when a laptop sleeps: time passes, no timer runs, and all of them are late together.
   */
  readonly suspendOneIn?: number;
}

/** A store that says before each of its writes, so the app can die there. */
export interface StormStorage extends TestStorage {
  beforeWrite: (kind: "open" | "commit" | "stage") => void;
  /** The files the device holds missing now, as its store has them. */
  missing?: () => Promise<readonly string[]>;
}

export interface StormResult {
  /** A text a user wrote and nobody replaced or deleted that no file of the server holds. */
  readonly lost: readonly string[];
  /** Where the places still disagreed when time ran out. */
  readonly unsettled: string | null;
  /**
   * The devices that said "syncing" for good although all places agreed, and whose host never said
   * that sync is stalled: the user would wait for nothing, and nothing would tell them (FR-107).
   */
  readonly stuck: string | null;
  /**
   * The devices that did not say "synced" although all places agreed and time ran out, each with the
   * state it said last and whether its host told the user that sync is stalled.
   */
  readonly unfinished: string | null;
  readonly journal: readonly string[];
  /** The kind and point of each kill, as run. */
  readonly kills: readonly string[];
  /** The devices as the run left them, for a look at what a stuck one still holds. */
  readonly devices: readonly TestDevice[];
}

export function hashOf(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function numbers(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

/** Every visible file of a device by path, as the hash of its bytes. */
export function held(device: TestDevice): Map<string, string> {
  const out = new Map<string, string>();
  for (const { path } of device.io.getFiles()) {
    const bytes = device.io.bytes(path);
    if (bytes !== null) out.set(path, hashOf(bytes));
  }
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
}

function serverHeld(world: World): Map<string, string> {
  const { store } = world.server;
  const out = new Map<string, string>();
  for (const path of [...store.plainPaths(VAULT)].sort()) {
    const bytes = store.userRead(VAULT, path);
    if (bytes !== null) out.set(path, hashOf(bytes));
  }
  return out;
}

export async function storm(options: StormOptions): Promise<StormResult> {
  const { seed, kills: total, sweep, only, checkEvery = 10 } = options;
  const random = numbers(seed);
  // Draws of their own, so a suspension changes nothing in the order of acts and kills.
  const naps = numbers(seed ^ 0x5bd1e995);
  const storages = ["desk", "phone"].map((name) => options.storage?.(name) ?? null);
  const opened = storages.filter((each): each is StormStorage => each !== null);
  const world = new World(options.idle?.(opened));
  const journal: string[] = [];
  const killed: string[] = [];
  const live = new Map<string, string>();
  /** Store writes left before the app dies, by device. */
  const storeKill = new Map<string, number>();
  const wrap =
    (name: string) =>
    (store: DeviceStore): DeviceStore => {
      const step = (): boolean => {
        const left = storeKill.get(name);
        if (left === undefined) return true;
        if (left > 0) {
          storeKill.set(name, left - 1);
          return true;
        }
        storeKill.delete(name);
        const device = devices.find((each) => each.name === name) as TestDevice;
        journal.push(`${world.clock.nowMs()} ${name} dies at a store write`);
        device.kill();
        return false;
      };
      return {
        load: () => store.load(),
        commit: (transaction) => (step() ? store.commit(transaction) : NEVER),
        stage: (hash, bytes) => (step() ? store.stage(hash, bytes) : NEVER),
        readStaged: (hash, range) => store.readStaged(hash, range),
      };
    };
  const deviceFor = (name: string, storage: StormStorage | null): TestDevice => {
    if (storage === null) return world.device(name, { wrapStore: wrap(name) });
    const step = wrap(name);
    // The same countdown, before each write of the real store; a dead app's write never lands.
    const counted = step({
      load: async () => null as never,
      commit: () => {},
      stage: () => {},
      readStaged: () => null,
    } as unknown as DeviceStore);
    storage.beforeWrite = (kind) => {
      if (kind === "open") return;
      if (counted.commit(undefined as never) === NEVER) throw new Error("the app died");
    };
    return world.device(name, { storage });
  };
  const devices = [
    deviceFor("desk", storages[0] ?? null),
    deviceFor("phone", storages[1] ?? null),
  ] as const;
  for (const device of devices) device.start();
  await world.run(5_000);

  const note = (device: TestDevice, what: string, path: string, hash: string | null): void => {
    journal.push(
      `${world.clock.nowMs()} ${device.name} ${what} ${path} ${hash?.slice(0, 12) ?? ""}`,
    );
  };
  const drop = (device: TestDevice, path: string): void => {
    const bytes = device.io.bytes(path);
    if (bytes === null) return;
    live.delete(hashOf(bytes));
    note(device, "replaces", path, hashOf(bytes));
  };
  let made = 0;
  const save = (device: TestDevice, path: string, content: string | Uint8Array): void => {
    drop(device, path);
    live.set(hashOf(content), path);
    note(device, "saves", path, hashOf(content));
    device.io.userSave(path, content);
  };
  const text = (device: TestDevice, size: number): string =>
    `${device.name} ${made++} ${"lorem ipsum\n".repeat(size)}`;
  let folders = [0, 0];

  const act = (): void => {
    const [at, pick, choice, where, name, size, large, moved] = [
      random(2),
      random(1 << 30),
      random(40),
      random(4),
      random(40),
      random(30),
      random(200_000),
      random(2),
    ] as [number, number, number, number, number, number, number, number];
    const device = devices[at] as TestDevice;
    if (device.io.dead || device.host === null) return;
    const own = `own ${at}/`;
    const all = [...held(device).keys()].filter((path) => !path.startsWith(`own ${1 - at}/`));
    const some = all[pick % Math.max(1, all.length)];
    const fresh = `${["", "notes/", "notes/deep/", own][where]}f ${name}.md`;
    if (some === undefined || choice < 14) {
      save(device, fresh, text(device, size));
    } else if (choice < 24) {
      save(device, some, text(device, size));
    } else if (choice < 27 && !some.startsWith(own)) {
      for (const each of devices) {
        if (!each.io.dead && each.host !== null) save(each, some, text(each, 0));
      }
    } else if (choice < 30) {
      const bytes = new Uint8Array(100_000 + large).fill(made++ & 0xff);
      new DataView(bytes.buffer).setUint32(0, made * 2 + at);
      save(device, `${own}large ${where}.bin`, bytes);
    } else if (choice < 35) {
      if (!some.startsWith(own)) return;
      const to = `${own}${["", "moved/"][moved]}r ${at} ${made++}.md`;
      note(device, `renames to ${to}`, some, null);
      device.io.userRename(some, to);
    } else if (choice < 36) {
      const from = `${own}folder ${folders[at]}`;
      const inside = [...held(device).keys()].filter((path) => path.startsWith(`${from}/`));
      if (inside.length === 0) {
        for (let i = 0; i < 4; i++) save(device, `${from}/x ${i}.md`, text(device, 0));
      } else {
        folders = folders.with(at, (folders[at] as number) + 1);
        note(device, `renames the folder to ${own}folder ${folders[at]}`, from, null);
        device.io.userRenameFolder(from, `${own}folder ${folders[at]}`);
      }
    } else {
      drop(device, some);
      note(device, "deletes", some, null);
      device.io.userDelete(some);
    }
  };
  const traffic = async (ms: number, until: () => boolean = () => false): Promise<void> => {
    for (let spent = 0; spent < ms; ) {
      const pause = random(25);
      spent += pause + 1;
      if (until()) {
        for (let draw = 0; draw < 8; draw++) random(1);
        continue;
      }
      if (options.suspendOneIn !== undefined && naps(options.suspendOneIn) === 0) {
        journal.push(`${world.clock.nowMs()} suspended`);
        await world.clock.suspend(SUSPENDED_MS);
      }
      if (options.inCalls !== true) {
        act();
        await world.run(pause + 1);
        continue;
      }
      let pending = true;
      const fire = (): void => {
        if (!pending) return;
        pending = false;
        act();
      };
      for (const device of devices) {
        device.io.beforeCall = fire;
        device.io.afterRead = fire;
      }
      await world.run(pause + 1);
      fire();
    }
  };
  const again = (device: TestDevice): void => {
    storeKill.delete(device.name);
    device.kill();
    device.start();
  };

  let stuck: string | null = null;
  let unfinished: string | null = null;
  const states = (): string[] =>
    devices.map((device) => {
      const said = device.status.received().findLast((record) => record.kind === "status");
      return said?.kind === "status" ? said.state : "nothing";
    });
  const settle = async (): Promise<string | null> => {
    let last = "";
    stuck = null;
    unfinished = null;
    for (let round = 0; round < 60; round++) {
      await world.run(10_000);
      for (const device of devices) {
        // The person presses "Download again" for each missing file the device lists.
        const storage = storages[devices.indexOf(device)] ?? null;
        const fileIds =
          storage === null
            ? [...device.storeDisk.tables.missing.values()].map((item) => item.fileId)
            : ((await storage.missing?.().catch(() => [])) ?? []);
        for (const file of fileIds) {
          device.host?.userChoice({ item: "missing", file, choice: "download-again" } as never);
        }
      }
      const places = [serverHeld(world), ...devices.map((device) => held(device))];
      const paths = new Set(places.flatMap((files) => [...files.keys()]));
      const differ = [...paths].filter(
        (path) => new Set(places.map((files) => files.get(path))).size > 1,
      );
      if (differ.length === 0) {
        const said = states();
        if (said.every((state) => state === "synced")) return null;
        unfinished = devices
          .map((device, i) => `${device.name}: ${said[i]}${device.stalled ? " (stalled)" : ""}`)
          .join(", ");
        const waiting = devices.filter((device, i) => said[i] === "syncing" && !device.stalled);
        stuck = waiting.length === 0 ? null : waiting.map((device) => device.name).join(", ");
        // A device whose host says that it is stalled has said all it will say.
        const told = devices.every((device, i) => said[i] === "synced" || device.stalled);
        if (round === 59 || told) return null;
        continue;
      }
      stuck = null;
      unfinished = null;
      last = differ
        .map(
          (path) =>
            `${path}: ${places.map((files) => files.get(path)?.slice(0, 8) ?? "-").join(" ")}`,
        )
        .join("; ");
    }
    return last;
  };
  const lost = (): string[] => {
    const hashes = new Set(serverHeld(world).values());
    return [...live]
      .filter(([hash]) => !hashes.has(hash))
      .map(([hash, path]) => `${path} ${hash.slice(0, 12)}`);
  };

  for (let kill = 1; kill <= total; kill++) {
    const device = devices[random(2)] as TestDevice;
    const choice = only ?? random(10);
    const point = sweep?.kill === kill ? sweep.point : null;
    const say = (what: string): void => {
      killed.push(`${kill} ${device.name} ${what}`);
      journal.push(`${world.clock.nowMs()} kill ${kill} ${device.name} ${what}`);
    };
    if (choice < 3) {
      // The server dies: what it was asked reaches it, and no answer comes back.
      const before = 20 + random(500);
      await traffic(point ?? before);
      const down = random(200);
      say(`server at ${point ?? before} ms for ${down} ms`);
      if (options.serverDeath === "full") world.server.store.setQuota(VAULT, 0);
      else world.server.fate = () => "lose-answer";
      await traffic(options.serverDeath === "full" ? down * 100 : down);
      world.server.store.setQuota(VAULT, null);
      world.server.fate = () => "answer";
    } else if (choice < 5) {
      const before = 20 + random(400);
      await traffic(point ?? before);
      say(`moment at ${point ?? before} ms`);
      again(device);
    } else if (choice < 7) {
      const steps = random(120);
      const window = 500 + random(300);
      say(`store after ${point ?? steps} writes`);
      storeKill.set(device.name, point ?? steps);
      await traffic(window);
      again(device);
    } else if (choice < 9) {
      const at = random(12);
      const tear = random(2) === 0 ? random(5_000) : null;
      const where = point ?? at;
      const cut = sweep?.kill === kill && sweep.tear !== undefined ? sweep.tear : tear;
      say(`vault at ${where} tear ${cut}`);
      device.io.crashAt(where, cut);
      await traffic(600, () => device.io.dead);
      device.io.noCrash();
      again(device);
    } else if (random(2) === 0) {
      const room = random(2) === 0 ? random(20_000) : random(20_000);
      say(`full with ${room} bytes`);
      device.io.free = room;
      await traffic(300);
      if (random(2) === 0) again(device);
      device.io.free = Number.POSITIVE_INFINITY;
    } else {
      say("offline");
      const name = device.name;
      world.server.fate = (_kind, who) => (who === name ? "lose-request" : "answer");
      await traffic(300);
      if (random(2) === 0) again(device);
      world.server.fate = () => "answer";
    }
    if (kill % checkEvery === 0 || kill === total) {
      const unsettled = await settle();
      const gone = lost();
      if (unsettled !== null || gone.length > 0 || unfinished !== null) {
        journal.push(`checked after kill ${kill}`);
        return { lost: gone, unsettled, stuck, unfinished, journal, kills: killed, devices };
      }
    }
  }
  return {
    lost: [],
    unsettled: null,
    stuck: null,
    unfinished: null,
    journal,
    kills: killed,
    devices,
  };
}
