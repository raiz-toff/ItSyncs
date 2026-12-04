/**
 * Property tests of the seen map (`identity/seen-map.ts`, data-model 3.11): random user actions and
 * device steps against a model vault whose files have real names.
 *
 * The model never tells the map anything but the events. A `LocalId` is tied to a real file once, at
 * the event that mints it, and every later stamp is checked against the file the user really acted on.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LocalId, VaultPath } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import {
  begin,
  confirmed,
  decideDelete,
  decideEcho,
  end,
  isUsers,
  merged,
  NOTHING_SEEN,
  type OwnStep,
  receive,
  type Seen,
  type SeenEvent,
  type Stamp,
  tainted,
} from "#src/identity/seen-map.js";
import { path } from "./harness.js";

const paths = new ScriptedPathPolicy();
const FOLDERS = ["d", "e", "g"] as const;
const FILES: readonly VaultPath[] = [
  path("a.md"),
  path("b.md"),
  ...FOLDERS.flatMap((f) => [path(`${f}/x.md`), path(`${f}/y.md`)]),
];

/** A small seeded generator, so a failing sequence can be run again. */
class Random {
  #state: number;
  constructor(seed: number) {
    this.#state = (seed * 2654435761 + 1) >>> 0;
  }
  below(n: number): number {
    this.#state = (Math.imul(this.#state, 1664525) + 1013904223) >>> 0;
    return Math.floor((this.#state / 4294967296) * n);
  }
  pick<T>(items: readonly T[]): T {
    return items[this.below(items.length)] as T;
  }
}

type RealFile = number;

/** An event on its way, with the real file it is about: the model's secret. */
interface Sent {
  readonly event: SeenEvent;
  readonly about: readonly (readonly [RealFile, VaultPath])[];
  readonly user: boolean;
}

interface Waiting extends Sent {
  readonly n: number;
  stamp: Stamp;
}

interface Chaos {
  /** Own echoes: dropped by the adapter but for deletes, or late, lost, repeated and let through. */
  readonly echoes: "suppressed" | "chaotic";
  readonly inFlight: boolean;
  readonly folders: boolean;
  /** Echoes of the device's own writes are among them. */
  readonly saves?: boolean;
  /** An echo other than a delete may come twice. */
  readonly repeats?: boolean;
}

class World {
  readonly vault = new Map<VaultPath, RealFile>();
  /** How often the user saved over each file: a step expects the bytes it was planned on. */
  readonly saves = new Map<RealFile, number>();
  seen: Seen = NOTHING_SEEN;
  readonly real = new Map<LocalId, RealFile>();
  /** The event that showed which real file a file known only by an echo is. */
  readonly learnt = new Map<LocalId, number>();
  readonly waiting: Waiting[] = [];
  readonly late: { readonly due: number; readonly sent: Sent }[] = [];
  readonly log: string[] = [];
  /** Every delete and move the user really made. */
  readonly did = new Set<string>();
  #files = 0;
  #clock = 0;
  /** Files a user delete or move was carried out for that the user did not make. */
  readonly wrong: string[] = [];

  readonly random: Random;
  readonly chaos: Chaos;

  constructor(random: Random, chaos: Chaos) {
    this.random = random;
    this.chaos = chaos;
  }

  fresh(): RealFile {
    this.#files += 1;
    return this.#files;
  }

  // The user.

  free(): VaultPath[] {
    return FILES.filter((p) => !this.vault.has(p));
  }

  user(): Sent[] {
    const held = [...this.vault.keys()];
    const kind = this.random.below(this.chaos.folders ? 10 : 9);
    const free = this.free();
    if (kind < 3 && free.length > 0) {
      const at = this.random.pick(free);
      this.vault.set(at, this.fresh());
      return [this.sent({ kind: "create", path: at }, [at])];
    }
    if (held.length === 0) return [];
    const at = this.random.pick(held);
    const file = this.vault.get(at) as RealFile;
    if (kind < 5) {
      this.saves.set(file, (this.saves.get(file) ?? 0) + 1);
      return [this.sent({ kind: "modify", path: at }, [at])];
    }
    if (kind < 7) {
      this.vault.delete(at);
      this.did.add(`delete ${file} ${at}`);
      return [{ event: { kind: "delete", path: at }, about: [[file, at]], user: true }];
    }
    if (kind < 9) {
      if (free.length === 0) return [];
      const to = this.random.pick(free);
      // The user's rename along a move of the device's own has its own test.
      if (this.alongOwnMove(at, to)) return [];
      this.vault.delete(at);
      this.vault.set(to, file);
      this.did.add(`move ${file} ${at}`);
      return [{ event: { kind: "rename", path: at, toPath: to }, about: [[file, at]], user: true }];
    }
    return this.folder();
  }

  alongOwnMove(from: VaultPath, to: VaultPath): boolean {
    return (
      this.seen.moves.some((m) => m.from === from && m.to === to) ||
      this.seen.open.some(
        ({ of }) =>
          of.kind === "step" && of.step.vacates?.path === from && of.step.puts?.path === to,
      )
    );
  }

  folder(): Sent[] {
    const from = this.random.pick(FOLDERS);
    const to = this.random.pick(FOLDERS);
    const inside = [...this.vault].filter(([p]) => p.startsWith(`${from}/`));
    if (from === to || inside.length === 0) return [];
    const moves = inside.map(
      ([p, file]) => [p, `${to}${p.slice(from.length)}` as VaultPath, file] as const,
    );
    if (moves.some(([, target]) => this.vault.has(target))) return [];
    for (const [p] of moves) this.vault.delete(p);
    for (const [from, target, file] of moves) {
      this.vault.set(target, file);
      this.did.add(`move ${file} ${from}`);
    }
    return [
      {
        event: { kind: "rename", path: path(from), toPath: path(to) },
        about: moves.map(([p, , file]) => [file, p] as const),
        user: true,
      },
    ];
  }

  sent(event: SeenEvent, at: readonly VaultPath[], user = true): Sent {
    return {
      event,
      about: at.map((p) => [this.vault.get(p) as RealFile, p] as const),
      user,
    };
  }

  // The core.

  deliver(sent: Sent): void {
    const [seen, n, stamp] = receive(this.seen, paths, sent.event);
    this.seen = seen;
    this.learn(sent, stamp, n);
    this.waiting.push({ ...sent, n, stamp });
    this.log.push(`#${n} ${JSON.stringify(sent.event)} ${JSON.stringify(stamp)}`);
  }

  /** The stamp's file gets its real name where the map minted it: the model is asked only then. */
  learn(sent: Sent, stamp: Stamp, n: number): void {
    if (stamp.kind !== "local" || this.real.has(stamp.local) || !sent.user) return;
    const [file] = sent.about;
    if (file === undefined) return;
    this.real.set(stamp.local, file[0]);
    this.learnt.set(stamp.local, n);
  }

  /** Where the events up to here say the device's own files are, for choosing a step. */
  step(): void {
    const choice = this.random.below(4);
    const vaultBefore = new Map(this.vault);
    const savesBefore = new Map(this.saves);
    const known = [...this.seen.at].filter(
      ([p, l]) => vaultBefore.get(p) === this.real.get(l) && vaultBefore.has(p),
    );
    let step: OwnStep | null = null;
    let apply: (() => Sent[]) | null = null;
    const free = this.free();
    if (choice === 0 && free.length > 0) {
      const to = this.random.pick(free);
      const [seen, local] = [{ ...this.seen, next: this.seen.next + 1 }, this.seen.next as LocalId];
      this.seen = seen;
      const file = this.fresh();
      this.real.set(local, file);
      step = { local, vacates: null, puts: { path: to, empty: true, hash: null } };
      apply = () => {
        this.vault.set(to, file);
        return [this.sent({ kind: "create", path: to }, [to], false)];
      };
    } else if (known.length > 0) {
      const [from, local] = this.random.pick(known);
      const file = vaultBefore.get(from) as RealFile;
      if (choice === 1 && free.length > 0) {
        const to = this.random.pick(free);
        step = {
          local,
          vacates: { path: from, echo: "rename" },
          puts: { path: to, empty: true, hash: null },
        };
        apply = () => {
          this.vault.delete(from);
          this.vault.set(to, file);
          return [
            {
              event: { kind: "rename", path: from, toPath: to },
              about: [[file, from]],
              user: false,
            },
          ];
        };
      } else if (choice === 2) {
        step = { local, vacates: { path: from, echo: "delete" }, puts: null };
        apply = () => {
          this.vault.delete(from);
          return [{ event: { kind: "delete", path: from }, about: [[file, from]], user: false }];
        };
      } else {
        step = { local, vacates: null, puts: { path: from, empty: false, hash: null } };
        apply = () => [this.sent({ kind: "modify", path: from }, [from], false)];
      }
    }
    if (step === null || apply === null) return;
    // A step at a path whose last rename is still undecided waits for that decision.
    const at = [step.vacates?.path, step.puts?.path];
    if (at.some((p) => p !== undefined && tainted(this.seen, paths, p))) return;
    this.log.push(`step ${JSON.stringify(step)}`);
    this.seen = begin(this.seen, step);
    const acts = this.chaos.inFlight ? this.random.below(4) : 0;
    const when = this.random.below(acts + 1);
    let done = false;
    const tryApply = (): void => {
      done = this.fits(step as OwnStep, vaultBefore, savesBefore);
      this.log.push(`applied ${done}`);
      if (done) this.echo((apply as () => Sent[])());
    };
    for (let i = 0; i < acts; i += 1) {
      if (i === when) tryApply();
      for (const sent of this.user()) this.deliver(sent);
    }
    if (when >= acts) tryApply();
    this.resolve(end(this.seen, paths, done));
  }

  resolve([seen, stamps]: ReturnType<typeof end>): void {
    this.seen = seen;
    for (const { n, stamp } of stamps) {
      const event = this.waiting.find((w) => w.n === n);
      if (event === undefined) continue;
      event.stamp = stamp;
      this.learn(event, stamp, n);
      this.log.push(`resolved #${n} ${JSON.stringify(stamp)}`);
    }
  }

  /** The step's own checks: its source holds its file, and its target is free. */
  fits(
    step: OwnStep,
    before: ReadonlyMap<VaultPath, RealFile>,
    saves: ReadonlyMap<RealFile, number>,
  ): boolean {
    const { vacates, puts } = step;
    const same = (at: VaultPath): boolean => {
      const file = this.vault.get(at);
      return (
        file !== undefined && file === before.get(at) && this.saves.get(file) === saves.get(file)
      );
    };
    if (vacates !== null && !same(vacates.path)) return false;
    if (puts === null) return true;
    return puts.empty ? !this.vault.has(puts.path) : same(puts.path);
  }

  echo(sent: readonly Sent[]): void {
    for (const one of sent) {
      // A delete event always reaches the core; the adapter drops any other it can tell is its own.
      const always = one.event.kind === "delete";
      if (this.chaos.echoes === "suppressed" && !always) continue;
      const save = one.event.kind === "create" || one.event.kind === "modify";
      if (save && this.chaos.saves !== true) continue;
      if (this.chaos.echoes === "suppressed") {
        this.deliver(one);
        continue;
      }
      // A removal is reported once: a second delete event there is the user's (FR-144).
      const times = this.random.pick(
        always ? [1] : this.chaos.repeats === true ? [0, 1, 1, 2] : [0, 1, 1],
      );
      const due = this.#clock + this.random.below(6);
      for (let i = 0; i < times; i += 1) this.late.push({ due, sent: one });
    }
  }

  pump(): void {
    this.#clock += 1;
    for (const item of this.late.filter((l) => l.due <= this.#clock)) {
      this.late.splice(this.late.indexOf(item), 1);
      this.deliver(item.sent);
    }
  }

  // Processing (rules 20 to 28), with the disk as the veto and never as the choice.

  process(): void {
    const event = this.waiting.shift();
    if (event === undefined) return;
    const { stamp } = event;
    if (stamp.kind === "echo-or" && event.event.kind === "rename") {
      const { path: from } = event.event;
      const user = isUsers(this.seen, paths, event.n, !this.vault.has(from));
      if (user) this.act(event, "move", stamp.local, from);
      this.resolve(decideEcho(this.seen, paths, event.n, user));
    }
    if (stamp.kind === "folder") {
      for (const m of stamp.members) {
        const at = this.seen.where.get(merged(this.seen, m.local));
        if (at !== undefined && this.vault.has(at)) this.act(event, "move", m.local, m.from);
      }
    }
    if (stamp.kind !== "local") return;
    const local = merged(this.seen, stamp.local);
    if (stamp.provided !== undefined) {
      const { step, path: at } = stamp.provided;
      if (this.seen.at.get(at) !== step || !this.vault.has(at)) return;
    }
    if (event.event.kind === "rename") {
      if (stamp.unknownSource !== true) this.act(event, "move", local, event.event.path);
      return;
    }
    if (event.event.kind !== "delete") {
      const at = this.seen.where.get(local);
      const found = at === undefined ? undefined : this.vault.get(at);
      const real = this.real.get(local);
      // A file the user put there since has its own event waiting, so the read is made again (21).
      const named = this.waiting.some((w) => w.event.path === at || touches(w.event, at));
      if (found !== undefined && !named) this.seen = confirmed(this.seen, new Set([local]));
      if (real === undefined) {
        // Known only by an echo: the bytes read there are what makes it a file.
        if (found !== undefined && !named) this.real.set(local, found);
        return;
      }
      if (found !== undefined && found !== real && !named && this.did.has(`delete ${real} ${at}`)) {
        // Deleted and saved again at its path is the same file saved again (FR-130).
        this.real.set(local, found);
      } else if (found !== undefined && found !== real && !named) {
        this.wrong.push(`#${event.n}: file ${found} read as ${real}`);
      }
      return;
    }
    const at = event.event.path;
    const stands = this.seen.at.get(at);
    const [seen, real] = decideDelete(
      this.seen,
      paths,
      event.n,
      stamp.local,
      at,
      this.vault.has(at),
    );
    this.seen = seen;
    if (!real) {
      // FR-130: the same file saved again. From here the two are one, as the decision says.
      const file = stands === undefined ? undefined : this.real.get(stands);
      if (stands !== undefined && file !== undefined && merged(seen, stands) === local) {
        this.real.set(local, file);
      }
      return;
    }
    this.act(event, "delete", local, at);
  }

  act(event: Waiting, what: string, local: LocalId, at: VaultPath): void {
    const real = this.real.get(merged(this.seen, local));
    // What the map minted for an echo is no file of the user's and no row names it.
    if (real === undefined || (this.learnt.get(merged(this.seen, local)) ?? 0) > event.n) return;
    if (this.did.has(`${what} ${real} ${at}`)) return;
    this.wrong.push(`#${event.n}: ${what} of file ${real} at ${at}`);
  }

  equal(): void {
    const said = [...this.seen.at].map(([p, l]) => `${p}=${this.real.get(l)}`).sort();
    const is = [...this.vault].map(([p, f]) => `${p}=${f}`).sort();
    assert.deepEqual(said, is, this.log.join("\n"));
  }
}

function touches(event: SeenEvent, at: VaultPath | undefined): boolean {
  if (at === undefined || event.kind !== "rename") return false;
  return (
    event.toPath === at || paths.isAncestor(event.path, at) || paths.isAncestor(event.toPath, at)
  );
}

function run(seed: number, chaos: Chaos, check: (world: World) => void): World {
  const world = new World(new Random(seed), chaos);
  for (let i = 0; i < 60; i += 1) {
    world.pump();
    const what = world.random.below(10);
    if (what < 6) for (const sent of world.user()) world.deliver(sent);
    else if (what < 8) world.step();
    else world.process();
    check(world);
  }
  while (world.waiting.length > 0 || world.late.length > 0) {
    world.pump();
    world.process();
  }
  return world;
}

const SEEDS = 2000;

function equalAfterEach(chaos: Chaos): void {
  for (let seed = 0; seed < SEEDS; seed += 1) {
    const world = run(seed, chaos, (w) => {
      if (w.late.length === 0 && w.seen.open.length === 0) w.equal();
    });
    assert.deepEqual(world.wrong, [], [`seed ${seed}`, ...world.log].join(String.fromCharCode(10)));
  }
}

/** The seeds at which a delete, a move or a save was taken for another file's. */
function wrongSeeds(chaos: Chaos): number[] {
  const out: number[] = [];
  for (let seed = 0; seed < SEEDS; seed += 1) {
    if (run(seed, chaos, () => undefined).wrong.length > 0) out.push(seed);
  }
  return out;
}

test("3.11: with every event delivered in order, the map is the vault", () => {
  equalAfterEach({ echoes: "suppressed", inFlight: false, folders: true });
});

test("3.11: with events received while a step is in flight, the map is the vault once its result is in", () => {
  equalAfterEach({ echoes: "suppressed", inFlight: true, folders: false });
});

test("3.11: no delete, move or save is taken for another file's, however late or lost the echoes of moves and removals", () => {
  assert.deepEqual(wrongSeeds({ echoes: "chaotic", inFlight: false, folders: true }), []);
});

test("3.11: the same with events received while a step is in flight", () => {
  assert.deepEqual(wrongSeeds({ echoes: "chaotic", inFlight: true, folders: false }), []);
});

test("3.11: the same with every echo repeated at times", () => {
  assert.deepEqual(
    wrongSeeds({ echoes: "chaotic", inFlight: true, folders: false, repeats: true }),
    [],
  );
});

test("3.11, the known limit: late echoes of the device's own writes are told from saves almost always", () => {
  const chaos = {
    echoes: "chaotic",
    inFlight: true,
    folders: true,
    saves: true,
    repeats: true,
  } as const;
  const wrong = wrongSeeds(chaos);
  assert.ok(wrong.length <= SEEDS / 100, `${wrong.length} of ${SEEDS}: ${wrong}`);
});
