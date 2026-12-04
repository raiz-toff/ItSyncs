/** A server and its devices, and the question whether everything agrees and nothing is lost. */
import { writeFileSync } from "node:fs";
import { Device, type DeviceOptions, hashOf, wait } from "./device.js";
import { Server } from "./server.js";

/** Connects a device through the plugin's own screens, as a person would. */
export async function pair(
  device: Device,
  server: Server,
  how: "code" | "link" = "code",
): Promise<void> {
  const { screen } = device;
  const { shortCode, link } = await server.code();
  if (how === "code") {
    device.command("connect");
    await wait(() => screen.modal !== null, "the first step");
    screen.type("Server address", server.url);
    screen.type("Code", shortCode);
    screen.press("Continue");
  } else {
    const query = new URL(link).searchParams;
    screen.protocolHandlers.get("itsyncs")?.(Object.fromEntries(query));
  }
  await wait(() => screen.modal?.title.textContent === "Is this your server?", "the second step");
  screen.type("Name of this device", device.name);
  screen.press("Connect this device");
  await wait(() => screen.modal?.title.textContent === "Before the first sync", "the third step");
}

/** What a person ticks before the first sync, each when it is asked. */
const TICKS = [
  "This is a test vault",
  "Yes, download them",
  "Yes, send this vault",
  "These belong together",
  "I understand the risk",
];

/** The comparison of the two sides has ended, with numbers or without. */
export async function compared(device: Device): Promise<void> {
  const { screen } = device;
  await wait(
    () => screen.describe().includes("Compare again"),
    "the comparison before the first sync",
  );
}

/** The person reads what the first sync will do, ticks what is asked, and starts. */
export async function startFirstSync(device: Device, watched = false): Promise<void> {
  const { screen } = device;
  await compared(device);
  for (const tick of TICKS) {
    if (!screen.button("Start first sync").off) break;
    if (screen.describe().includes(tick)) screen.toggle(tick);
  }
  screen.press("Start first sync");
  await wait(() => screen.modal?.title.textContent !== "Before the first sync", "the start");
  if (watched) return;
  const done = screen.modal?.title.textContent === "Connected";
  screen.press(done ? "Done" : "Continue in the background");
}

export interface Difference {
  readonly path: string;
  readonly where: readonly string[];
}

/** Where the devices, the plain files and the newest revisions do not hold the same. */
export function differences(server: Server, devices: readonly Device[]): Difference[] {
  type Place = readonly [string, Map<string, string>, readonly string[]];
  const places: Place[] = [
    ...devices.map((device): Place => [device.name, device.files(), device.skipped]),
    ["plain files", server.files(), []],
    ["history", server.history().live, []],
  ];
  const paths = new Set(places.flatMap(([, files]) => [...files.keys()]));
  const out: Difference[] = [];
  for (const path of paths) {
    // A device that skips a folder holds what it likes there: it keeps its files and gets no others.
    const due = places.filter(([, , skipped]) => !skipped.some((f) => skips(f, path)));
    const held = due.map(([name, files]) => `${name}: ${files.get(path)?.slice(0, 8) ?? "-"}`);
    if (new Set(due.map(([, files]) => files.get(path))).size > 1) out.push({ path, where: held });
  }
  return out;
}

function skips(folder: string, path: string): boolean {
  return path.toLowerCase().startsWith(`${folder.toLowerCase()}/`);
}

/**
 * The person at the device answers what only a person can. A file that went while the app was dead is
 * missing, and no delete: it is downloaded again. Returns what was pressed.
 */
export async function answerMissing(device: Device): Promise<string | null> {
  if ((await device.details()).missing === "0") return null;
  if (device.screen.leaves.length === 0) {
    device.command("open-panel");
    await wait(() => device.screen.leaves.length > 0, "the panel");
  }
  const nodes = device.screen.leaves[0]?.view.contentEl.all() ?? [];
  const button = nodes.find((node) => node.tag === "button" && /^Download/.test(node.textContent));
  button?.raise("click");
  return button?.textContent ?? null;
}

/** Resolves once every device says it is synced and all places agree. */
export async function settled(
  server: Server,
  devices: readonly Device[],
  limitMs = 120_000,
  answered?: (label: string) => void,
): Promise<void> {
  const until = Date.now() + limitMs;
  let round = 0;
  for (;;) {
    const states = await Promise.all(
      devices.map(async (device) => {
        const { state, waiting } = await device.details();
        return state === "synced" && waiting === "0";
      }),
    );
    // Reading the server's folders takes longer than a sync, so it comes last.
    if (!states.includes(false) && differences(server, devices).length === 0) {
      return;
    }
    if (Date.now() > until) {
      const said = await Promise.all(devices.map((device) => device.details()));
      const { revisions } = server.history();
      const about = differences(server, devices)
        .slice(0, 5)
        .map(({ path }) => ({
          path,
          revisions: revisions
            .filter((r) => revisions.some((each) => each.path === path && each.file === r.file))
            .map((r) => `${r.seq} ${r.file.slice(-6)} ${r.path} ${r.hash.slice(0, 8)} ${r.state}`),
        }));
      const trace = differences(server, devices)
        .slice(0, 3)
        .flatMap(({ path }) => {
          const ids = revisions.filter((r) => r.path === path).map((r) => r.file);
          return devices.map((device) => device.trace(path, ...new Set(ids)));
        });
      if (process.env.ITSYNCS_TRACE !== undefined) {
        const all = devices.flatMap((d) => d.messages.map((m) => `${d.name} ${m}`));
        writeFileSync(process.env.ITSYNCS_TRACE, all.join("\n"));
      }
      // What each device still has to do, and what it logged, before the start changes it.
      const before = devices.map((d) => [
        d.name,
        ...d.rows(),
        ...d.screen.clipboard.split("\n").slice(-80),
      ]);
      // Whether a start of the app puts it right tells a lost event from a wrong record.
      for (const device of devices) {
        device.kill();
        await device.start();
      }
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      const after = differences(server, devices).slice(0, 5);
      const later = await Promise.all(devices.map((device) => device.details()));
      const rows = devices.map((d) => [d.name, ...d.rows()]);
      throw new Error(
        `after a start: ${JSON.stringify(after)} ${JSON.stringify(later.map((d) => [d.state, d.missing]))} ${JSON.stringify(trace, null, 1)} not settled: ${JSON.stringify(about, null, 1)} ${JSON.stringify(differences(server, devices).slice(0, 12), null, 1)} ${JSON.stringify(said, null, 1)} ${devices.map((d) => d.screen.clipboard.split("\n").slice(-30).join("\n")).join("\n---\n")}\nbefore the start: ${JSON.stringify(before, null, 1)}\nafter the start: ${JSON.stringify(rows, null, 1)}`,
      );
    }
    // A person who looks at the app makes it check, which is sooner than its own timer.
    if (++round % 20 === 0) for (const device of devices) device.command("sync-now");
    if (answered !== undefined && round % 20 === 10) {
      for (const device of devices) {
        const label = await answerMissing(device);
        if (label !== null) answered(label);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Texts that users wrote, and what became of each. Every text is unique, so it names one save. */
export class Ledger {
  readonly #live = new Map<string, string>();
  /** Hashes a user replaced or deleted. They may be in the history alone. */
  readonly gone = new Set<string>();
  /** Hashes the server was seen to have. They may never leave its history. */
  readonly kept = new Set<string>();
  /** Every save, replace and delete of a user, with its time, device, path and hash, for a loss. */
  readonly journal: string[] = [];
  #made = 0;

  save(device: Device, path: string, size = 0): string {
    device.acts.push(`${Math.round(performance.now())} user saves ${path}`);
    this.#drop(device, path);
    const text = `${device.name} ${this.#made++} ${"lorem ipsum\n".repeat(size)}`;
    this.#live.set(hashOf(text), path);
    this.#note(device, "saves", path, hashOf(text));
    device.io.userSave(path, text);
    return text;
  }

  saveBytes(device: Device, path: string, bytes: Uint8Array): void {
    this.#drop(device, path);
    this.#live.set(hashOf(bytes), path);
    this.#note(device, "saves", path, hashOf(bytes));
    device.io.userSave(path, bytes);
  }

  delete(device: Device, path: string): void {
    device.acts.push(`${Math.round(performance.now())} user deletes ${path}`);
    this.#drop(device, path);
    this.#note(device, "deletes", path, null);
    device.io.userDelete(path);
  }

  /** A file that stood in the vault before the plugin came. */
  seeded(device: Device, path: string, content: string | Uint8Array): void {
    device.io.seed(path, content);
    this.#live.set(hashOf(content), path);
  }

  /** A user wrote this text by some other way, replacing another. */
  replaced(old: string, text: string, path: string): void {
    this.#live.delete(hashOf(old));
    this.gone.add(hashOf(old));
    this.#live.set(hashOf(text), path);
  }

  #drop(device: Device, path: string): void {
    const held = device.io.bytes(path);
    if (held === null) return;
    const hash = hashOf(held);
    this.#live.delete(hash);
    this.gone.add(hash);
    this.#note(device, "replaces", path, hash);
  }

  #note(device: Device, what: string, path: string, hash: string | null): void {
    const time = Math.round(performance.now());
    this.journal.push(`${time} ${device.name} ${what} ${path} ${hash?.slice(0, 12) ?? ""}`);
  }

  /** What a user wrote and nobody replaced or deleted, and is in no file of the server. */
  lost(server: Server): string[] {
    return this.lostHashes(server).map(([, path]) => path);
  }

  /** The same, with each text's hash. */
  lostHashes(server: Server): [hash: string, path: string][] {
    const held = new Set(server.files().values());
    return [...this.#live].filter(([hash]) => !held.has(hash));
  }

  /** Remembers what the server has now, and names what it had before and has no more. */
  forgotten(server: Server): string[] {
    const blobs = server.blobs();
    const history = new Set(server.history().revisions.map((revision) => revision.hash));
    const out = [...this.kept].filter((hash) => !blobs.has(hash) || !history.has(hash));
    for (const hash of server.files().values()) this.kept.add(hash);
    return out;
  }
}

export class World {
  readonly server: Server;
  readonly devices: Device[] = [];
  readonly ledger = new Ledger();

  constructor(server: Server) {
    this.server = server;
  }

  static async make(env: NodeJS.ProcessEnv = {}): Promise<World> {
    const world = new World(await Server.make(env));
    await world.server.start();
    return world;
  }

  device(name: string, options: Omit<DeviceOptions, "name"> = {}): Device {
    const device = new Device({ name, ...options });
    this.devices.push(device);
    return device;
  }

  settled(limitMs?: number, answered?: (label: string) => void): Promise<void> {
    return settled(this.server, this.devices, limitMs, answered);
  }

  /** Settled, and nothing anybody wrote is lost. */
  async check(limitMs?: number, answered?: (label: string) => void): Promise<void> {
    await this.settled(limitMs, answered);
    const lost = this.ledger.lostHashes(this.server);
    if (lost.length > 0) {
      this.#reportLoss(lost);
      throw new Error(`lost: ${lost.map(([, path]) => path).join(", ")}`);
    }
    const forgotten = this.ledger.forgotten(this.server);
    if (forgotten.length > 0) throw new Error(`no longer in the history: ${forgotten.length}`);
  }

  /**
   * Everything known of each lost text, so one run is enough to tell where it went: the user's acts
   * at its path, the server's revisions, and each device's records, vault calls, bin and messages.
   * Written next to `ITSYNCS_TRACE`, or to `ITSYNCS_LOST`.
   */
  #reportLoss(lost: readonly [hash: string, path: string][]): void {
    const where = process.env.ITSYNCS_LOST ?? `${process.env.ITSYNCS_TRACE ?? ""}.lost.json`;
    if (where === ".lost.json") return;
    const { revisions } = this.server.history();
    const blobs = this.server.blobs();
    const report = lost.map(([hash, path]) => {
      const short = hash.slice(0, 12);
      const files = new Set(
        revisions.filter((r) => r.hash === hash || r.path === path).map((r) => r.file),
      );
      return {
        path,
        hash,
        blobKept: blobs.has(hash),
        journal: this.ledger.journal.filter((line) => line.includes(path) || line.includes(short)),
        revisions: revisions
          .filter((r) => files.has(r.file))
          .map(
            (r) => `${r.seq} ${r.file} ${r.revision} ${r.path} ${r.hash.slice(0, 12)} ${r.state}`,
          ),
        devices: this.devices.map((device) => ({
          ...(device.trace(path, hash, ...files) as object),
          bin: device.io.trashed
            .filter((each) => hashOf(each.bytes) === hash)
            .map((each) => each.path),
          hidden: device.io
            .hiddenFiles()
            .filter((each) => hashOf(each.bytes) === hash)
            .map((each) => each.path),
          holds:
            device.io.bytes(path) === null ? null : hashOf(device.io.bytes(path) as Uint8Array),
        })),
      };
    });
    const messages = this.devices.flatMap((d) => d.messages.map((m) => `${d.name} ${m}`));
    const acts = this.devices.flatMap((d) => d.acts.map((a) => `${d.name} ${a}`));
    writeFileSync(
      where,
      JSON.stringify({ report, journal: this.ledger.journal, acts, messages }, null, 1),
    );
  }

  async end(): Promise<void> {
    for (const device of this.devices) device.kill();
    await this.server.end();
  }
}
