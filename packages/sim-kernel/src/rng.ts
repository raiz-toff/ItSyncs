/**
 * Named random streams (rule K4). Each stream is a xoshiro128** generator whose state comes from
 * SplitMix32, seeded from the run's seed and the stream's label. A stream's output depends on
 * nothing else, so adding, removing or disabling one stream cannot disturb another (SP-221).
 */
import { utf8Encode } from "@obsidockd/protocol";

const TWO_32 = 4294967296;
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const SPLITMIX32_GAMMA = 0x9e3779b9;

/** The streams every run has (contract section 2). */
export const CORE_STREAM_LABELS = [
  "scheduler",
  "network",
  "workload",
  "crash",
  "clock",
  "effect-latency",
] as const;

/** The stream behind the server's `env.random`. */
export const SERVER_RANDOM_LABEL = "env.random:server";

/** The stream behind one device's `env.random`. */
export function deviceRandomLabel(device: string): string {
  return `env.random:device:${device}`;
}

/** The stream a registered fault type draws from. */
export function faultStreamLabel(fault: string): string {
  return `fault:${fault}`;
}

function assertUint32(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value >= TWO_32) {
    throw new RangeError(`${name} must be an unsigned 32-bit integer`);
  }
}

/** FNV-1a over `bytes`, continuing from `basis`. */
export function fnv1a32(bytes: Uint8Array, basis: number = FNV_OFFSET_BASIS): number {
  let hash = basis;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, FNV_PRIME);
  return hash >>> 0;
}

/** SplitMix32: a golden-ratio counter passed through the MurmurHash3 `fmix32` finaliser. */
export class SplitMix32 {
  private state: number;

  constructor(seed: number) {
    assertUint32(seed, "seed");
    this.state = seed;
  }

  next(): number {
    this.state = (this.state + SPLITMIX32_GAMMA) | 0;
    let z = this.state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
    return (z ^ (z >>> 16)) >>> 0;
  }
}

function rotl(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}

/** xoshiro128** 1.1 by Blackman and Vigna. */
export class Xoshiro128StarStar {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  constructor(s0: number, s1: number, s2: number, s3: number) {
    assertUint32(s0, "s0");
    assertUint32(s1, "s1");
    assertUint32(s2, "s2");
    assertUint32(s3, "s3");
    if ((s0 | s1 | s2 | s3) === 0) throw new RangeError("xoshiro128** state must not be all zero");
    this.s0 = s0 | 0;
    this.s1 = s1 | 0;
    this.s2 = s2 | 0;
    this.s3 = s3 | 0;
  }

  next(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5), 7), 9) >>> 0;
    const t = this.s1 << 9;
    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl(this.s3, 11);
    return result;
  }
}

/**
 * The 32-bit value that seeds a stream: FNV-1a over the label's UTF-8 bytes, then over the seed's
 * four little-endian bytes. The seed has a fixed width, so no two label and seed pairs share an
 * input, and two labels whose hashes differ keep different values under every seed.
 */
export function streamSeed(seed: number, label: string): number {
  assertUint32(seed, "seed");
  const seedBytes = Uint8Array.of(
    seed & 255,
    (seed >>> 8) & 255,
    (seed >>> 16) & 255,
    (seed >>> 24) & 255,
  );
  return fnv1a32(seedBytes, fnv1a32(utf8Encode(label)));
}

/**
 * The generator for one stream. SplitMix32's output function is a bijection and its four counter
 * values differ, so at most one state word can be zero and the state is never all zero.
 */
function streamGenerator(seed: number, label: string): Xoshiro128StarStar {
  const mixer = new SplitMix32(streamSeed(seed, label));
  return new Xoshiro128StarStar(mixer.next(), mixer.next(), mixer.next(), mixer.next());
}

/** Thrown when code draws from a stream that was registered but not enabled. */
export class DisabledStreamError extends Error {
  override readonly name = "DisabledStreamError";
  readonly label: string;

  constructor(label: string) {
    super(`random stream "${label}" is registered but disabled, so it must not be drawn from`);
    this.label = label;
  }
}

/** One named stream. A disabled stream holds no generator and every draw throws. */
export class RandomStream {
  readonly label: string;
  readonly enabled: boolean;
  private readonly generator: Xoshiro128StarStar | null;
  private drawCount = 0;

  constructor(label: string, generator: Xoshiro128StarStar | null) {
    this.label = label;
    this.enabled = generator !== null;
    this.generator = generator;
  }

  /** How many 32-bit values this stream has produced. */
  get draws(): number {
    return this.drawCount;
  }

  nextUint32(): number {
    if (this.generator === null) throw new DisabledStreamError(this.label);
    this.drawCount++;
    return this.generator.next();
  }

  /** A uniform integer in `[0, bound)`, by rejection, so no value is favoured. */
  nextBelow(bound: number): number {
    if (!Number.isInteger(bound) || bound < 1 || bound > TWO_32) {
      throw new RangeError("bound must be an integer from 1 to 2^32");
    }
    const limit = TWO_32 - (TWO_32 % bound);
    let value = this.nextUint32();
    while (value >= limit) value = this.nextUint32();
    return value % bound;
  }

  /** A uniform integer from `min` to `max`, both included. */
  nextInRange(min: number, max: number): number {
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max < min) {
      throw new RangeError("range must be two safe integers in order");
    }
    return min + this.nextBelow(max - min + 1);
  }

  /** True with probability `numerator / denominator`. Always draws, whatever the odds. */
  chance(numerator: number, denominator: number): boolean {
    if (!Number.isInteger(numerator) || numerator < 0 || numerator > denominator) {
      throw new RangeError("numerator must be an integer from 0 to the denominator");
    }
    return this.nextBelow(denominator) < numerator;
  }

  /** One element of a non-empty array. */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new RangeError("cannot pick from an empty array");
    return items[this.nextBelow(items.length)] as T;
  }
}

export interface StreamOptions {
  /** A disabled stream draws nothing. Defaults to true. */
  enabled?: boolean;
}

/** The streams of one run, all derived from the run's seed. */
export class RandomStreams {
  readonly seed: number;
  private readonly streams = new Map<string, RandomStream>();
  private readonly labelByHash = new Map<number, string>();

  constructor(seed: number) {
    assertUint32(seed, "seed");
    this.seed = seed;
  }

  /**
   * Registers a stream. Registration draws nothing from any stream. Two labels with the same hash
   * would produce identical streams, so that is refused instead of silently correlating them.
   */
  register(label: string, options: StreamOptions = {}): RandomStream {
    if (label.length === 0) throw new RangeError("a stream label must not be empty");
    if (this.streams.has(label)) throw new RangeError(`stream "${label}" is already registered`);
    const hash = fnv1a32(utf8Encode(label));
    const other = this.labelByHash.get(hash);
    if (other !== undefined) {
      throw new RangeError(`stream labels "${other}" and "${label}" have the same hash`);
    }
    const enabled = options.enabled ?? true;
    const stream = new RandomStream(label, enabled ? streamGenerator(this.seed, label) : null);
    this.labelByHash.set(hash, label);
    this.streams.set(label, stream);
    return stream;
  }

  /** A stream registered earlier. An unknown label is a kernel bug, so it throws. */
  stream(label: string): RandomStream {
    const stream = this.streams.get(label);
    if (stream === undefined) throw new RangeError(`stream "${label}" is not registered`);
    return stream;
  }

  /** Registered labels, in registration order. */
  labels(): readonly string[] {
    return [...this.streams.keys()];
  }
}
