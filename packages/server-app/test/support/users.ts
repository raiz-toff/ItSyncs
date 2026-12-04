/** Two users who save, edit, rename and delete at random, and what they may expect to find again. */
import type { HeadlessDevice } from "./headless-device.js";

/** A small generator, so a seed names the same choices. Timing still differs from run to run. */
export function numbers(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

export class Users {
  readonly devices: readonly HeadlessDevice[];
  /** Texts a user saved, and no user has replaced or deleted since. */
  readonly alive = new Set<string>();
  readonly counts = { save: 0, edit: 0, rename: 0, delete: 0, both: 0, large: 0, burst: 0 };
  readonly #random: (below: number) => number;
  #made = 0;

  constructor(devices: readonly HeadlessDevice[], random: (below: number) => number) {
    this.devices = devices;
    this.#random = random;
  }

  #save(at: number, path: string, size = 0): void {
    const device = this.devices[at] as HeadlessDevice;
    const before = device.text(path);
    if (before !== null) this.alive.delete(before);
    const text = `${at} ${this.#made++} ${"lorem ipsum ".repeat(size)}`;
    device.save(path, text);
    this.alive.add(text);
  }

  /** One user saves many new notes at once, as a folder copied into the vault. */
  burst(count: number): void {
    const at = this.#random(2);
    const folder = `burst${this.#random(3)}/`;
    this.counts.burst += count;
    for (let index = 0; index < count; index++) this.#save(at, `${folder}n${this.#random(400)}.md`);
  }

  act(): void {
    const at = this.#random(2);
    const device = this.devices[at] as HeadlessDevice;
    // A file both users change at once while one of them renames it may wait for a user's choice of
    // another name, which is not the subject here. So a user renames only files of its own folder.
    const own = `own${at}/`;
    const paths = device.paths().filter((path) => !path.startsWith(`own${1 - at}/`));
    const some = paths[this.#random(Math.max(1, paths.length))];
    const choice = this.#random(20);
    const fresh = `${["", "notes/", "notes/deep/", own][this.#random(4)]}f${this.#random(60)}.md`;
    if (some === undefined || choice < 6) {
      this.counts.save++;
      this.#save(at, fresh);
    } else if (choice < 12) {
      this.counts.edit++;
      this.#save(at, some);
    } else if (choice < 14 && !some.startsWith(own)) {
      this.counts.both++;
      this.#save(0, some);
      this.#save(1, some);
    } else if (choice < 15) {
      this.counts.large++;
      this.#save(at, `large${this.#random(4)}.txt`, 15_000 + this.#random(15_000));
    } else if (choice < 18) {
      if (!some.startsWith(own)) return;
      const to = `${own}${["", "moved/"][this.#random(2)]}${this.#made++}.md`;
      this.counts.rename++;
      device.rename(some, to);
    } else {
      this.counts.delete++;
      const before = device.text(some);
      if (before !== null) this.alive.delete(before);
      device.remove(some);
    }
  }
}

export const contentsOf = (device: HeadlessDevice): Map<string, string> =>
  new Map(device.paths().map((path) => [path, device.text(path) ?? ""]));

export const sorted = (files: Map<string, string>): [string, string][] =>
  [...files].sort(([a], [b]) => (a < b ? -1 : 1));
