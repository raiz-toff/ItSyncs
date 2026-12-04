import assert from "node:assert/strict";
import { test } from "node:test";
import { utf8Encode } from "@obsidockd/protocol";
import {
  CORE_STREAM_LABELS,
  DisabledStreamError,
  deviceRandomLabel,
  faultStreamLabel,
  fnv1a32,
  RandomStreams,
  SERVER_RANDOM_LABEL,
  SplitMix32,
  streamSeed,
  Xoshiro128StarStar,
} from "#src/rng.js";

function take(next: () => number, count: number): number[] {
  return Array.from({ length: count }, next);
}

// Published by the rand_xoshiro crate (rust-random/rngs, xoshiro128starstar.rs, test `reference`),
// which records them as produced by the reference C implementation, version 1.1.
test("xoshiro128** matches the published reference outputs", () => {
  const generator = new Xoshiro128StarStar(1, 2, 3, 4);
  assert.deepEqual(
    take(() => generator.next(), 10),
    [
      11520, 0, 5927040, 70819200, 2031721883, 1637235492, 1287239034, 3734860849, 3729100597,
      4258142804,
    ],
  );
});

test("xoshiro128** refuses the all-zero state", () => {
  assert.throws(() => new Xoshiro128StarStar(0, 0, 0, 0), RangeError);
});

// SplitMix32's output function is MurmurHash3's fmix32. MurmurHash3_x86_32 of the empty input is
// fmix32(seed), and its published vectors are 0x514E28B7 for seed 1 and 0x81F16F39 for 0xFFFFFFFF.
// The states below are those seeds minus the gamma 0x9E3779B9, modulo 2^32.
test("the SplitMix32 output function matches published MurmurHash3 vectors", () => {
  assert.equal(new SplitMix32(0x61c88648).next(), 0x514e28b7);
  assert.equal(new SplitMix32(0x61c88646).next(), 0x81f16f39);
});

// No published output listing exists for SplitMix32. These come from compiling Kaito Udagawa's
// CC0 C source (umireon/my-random-stuff, xorshift/splitmix32.c), confirmed by a separate Python
// big-integer implementation.
test("SplitMix32 matches the reference C implementation", () => {
  const vectors: readonly (readonly [number, readonly number[]])[] = [
    [0, [2462723854, 1020716019, 454327756, 1275600319, 1215922603, 3678440605]],
    [1, [2527132011, 314344336, 2535364964, 2041432039, 1495043544, 3445983177]],
    [42, [939911724, 3948730756, 321366731, 3317318717, 527392959, 2701967985]],
    [4294967295, [920564995, 4230986166, 697614773, 1778835764, 280495159, 1500331647]],
  ];
  for (const [seed, expected] of vectors) {
    const generator = new SplitMix32(seed);
    assert.deepEqual(
      take(() => generator.next(), expected.length),
      expected,
    );
  }
});

// Landon Curt Noll's test_fnv.c, table fnv1a_32_vector.
test("FNV-1a matches the published vectors", () => {
  const vectors: readonly (readonly [string, number])[] = [
    ["", 0x811c9dc5],
    ["a", 0xe40c292c],
    ["b", 0xe70c2de5],
    ["c", 0xe60c2c52],
    ["d", 0xe10c2473],
    ["e", 0xe00c22e0],
    ["f", 0xe30c2799],
    ["fo", 0x6222e842],
    ["foobar", 0xbf9cf968],
  ];
  for (const [text, expected] of vectors) assert.equal(fnv1a32(utf8Encode(text)), expected, text);
});

// Whole-stream vectors from the same C program and Python implementation: FNV-1a over the label's
// UTF-8 bytes and the seed's little-endian bytes, four SplitMix32 words, then xoshiro128**.
const STREAM_VECTORS: readonly {
  seed: number;
  label: string;
  mixed: number;
  out: readonly number[];
}[] = [
  {
    seed: 0,
    label: "scheduler",
    mixed: 3625971642,
    out: [
      3594608350, 2905085834, 2054424309, 2219622193, 2266532437, 1595285008, 2866816861,
      3130714968,
    ],
  },
  {
    seed: 42,
    label: "network",
    mixed: 1575601887,
    out: [
      3639649294, 3506412765, 902096039, 358104613, 973699619, 3756840688, 1891973694, 905882415,
    ],
  },
  {
    seed: 4294967295,
    label: "fault:message-loss",
    mixed: 927990906,
    out: [
      4123419154, 2246321832, 2458341545, 3062652566, 1743409239, 2354707800, 254915913, 346865794,
    ],
  },
  {
    seed: 7,
    label: "device:café",
    mixed: 249860632,
    out: [
      1235226117, 3987281815, 3227499079, 3148887618, 473751757, 588475399, 1103727671, 1037692405,
    ],
  },
  {
    // Four different seed bytes, so a dropped or repeated byte cannot go unnoticed.
    seed: 0x12345678,
    label: "workload",
    mixed: 831987092,
    out: [
      1638948690, 766764970, 2205324589, 493672152, 844847454, 3104442359, 133725471, 3561575605,
    ],
  },
];

test("a named stream matches the independently computed vectors", () => {
  for (const { seed, label, mixed, out } of STREAM_VECTORS) {
    assert.equal(streamSeed(seed, label), mixed, label);
    const stream = new RandomStreams(seed).register(label);
    assert.deepEqual(
      take(() => stream.nextUint32(), out.length),
      out,
      label,
    );
  }
});

test("a label is hashed as written, with no Unicode normalisation", () => {
  assert.notEqual(streamSeed(7, "device:café"), streamSeed(7, "device:café"));
});

function outputs(streams: RandomStreams, label: string, count = 32): number[] {
  const stream = streams.stream(label);
  return take(() => stream.nextUint32(), count);
}

function baseline(seed: number, label: string): number[] {
  const streams = new RandomStreams(seed);
  streams.register(label);
  return outputs(streams, label);
}

test("K4: registering more streams does not change an existing stream", () => {
  for (const seed of [0, 1, 42, 4294967295]) {
    for (const label of CORE_STREAM_LABELS) {
      const streams = new RandomStreams(seed);
      streams.register(faultStreamLabel("a-later-fault"));
      for (const other of CORE_STREAM_LABELS) streams.register(other);
      streams.register(deviceRandomLabel("A"));
      streams.register(SERVER_RANDOM_LABEL);
      assert.deepEqual(outputs(streams, label), baseline(seed, label), `${seed} ${label}`);
    }
  }
});

test("K4: drawing from one stream does not change another, however the draws interleave", () => {
  const streams = new RandomStreams(42);
  const network = streams.register("network");
  const workload = streams.register("workload");
  const crash = streams.register("crash");
  const seen: number[] = [];
  for (let i = 0; i < 32; i++) {
    for (let j = 0; j < i % 5; j++) workload.nextUint32();
    seen.push(network.nextUint32());
    crash.nextBelow(7);
  }
  assert.deepEqual(seen, baseline(42, "network"));
});

test("SP-221: a registered but disabled stream draws nothing and changes no other stream", () => {
  const seed = 1234;
  const streams = new RandomStreams(seed);
  const disabled = streams.register(faultStreamLabel("extra"), { enabled: false });
  for (const label of CORE_STREAM_LABELS) streams.register(label);

  assert.equal(disabled.enabled, false);
  assert.throws(() => disabled.nextUint32(), DisabledStreamError);
  assert.throws(() => disabled.nextBelow(10), DisabledStreamError);
  assert.throws(() => disabled.chance(1, 2), DisabledStreamError);
  assert.throws(() => disabled.pick([1, 2, 3]), DisabledStreamError);
  assert.equal(disabled.draws, 0);

  for (const label of CORE_STREAM_LABELS) {
    assert.deepEqual(outputs(streams, label), baseline(seed, label), label);
  }
});

test("streams with different labels or different seeds differ", () => {
  const labels = [...CORE_STREAM_LABELS, SERVER_RANDOM_LABEL, deviceRandomLabel("A")];
  const firsts = labels.map((label) => baseline(9, label).join());
  assert.equal(new Set(firsts).size, labels.length);
  assert.notDeepEqual(baseline(1, "network"), baseline(2, "network"));
});

test("two labels whose hashes collide are refused", () => {
  // "costarring" and "liquid" are a known FNV-1a 32-bit collision.
  assert.equal(fnv1a32(utf8Encode("costarring")), fnv1a32(utf8Encode("liquid")));
  const streams = new RandomStreams(0);
  streams.register("costarring");
  assert.throws(() => streams.register("liquid"), /same hash/);
});

test("registration refuses bad input and unknown streams", () => {
  const streams = new RandomStreams(0);
  streams.register("network");
  assert.throws(() => streams.register("network"), /already registered/);
  assert.throws(() => streams.register(""), /empty/);
  assert.throws(() => streams.register("\ud800"), RangeError);
  assert.throws(() => streams.stream("missing"), /not registered/);
  assert.deepEqual(streams.labels(), ["network"]);
  for (const seed of [-1, 1.5, 4294967296, Number.NaN]) {
    assert.throws(() => new RandomStreams(seed), RangeError);
  }
});

// Expected values are worked from the first outputs of the "scheduler" vector above.
test("nextBelow reduces accepted draws and rejects the biased tail", () => {
  const small = new RandomStreams(0).register("scheduler");
  assert.deepEqual(
    take(() => small.nextBelow(10), 3),
    [0, 4, 9],
  );
  assert.equal(small.draws, 3);

  // The limit for this bound is 3,000,000,000, so the first output, 3594608350, is rejected.
  const large = new RandomStreams(0).register("scheduler");
  assert.equal(large.nextBelow(3000000000), 2905085834);
  assert.equal(large.draws, 2);
});

test("nextInRange, chance and pick follow from nextBelow", () => {
  const ranged = new RandomStreams(0).register("scheduler");
  assert.equal(ranged.nextInRange(100, 109), 100);
  assert.equal(ranged.nextInRange(-5, 4), -1);

  const odds = new RandomStreams(0).register("scheduler");
  assert.equal(odds.chance(0, 10), false);
  assert.equal(odds.chance(10, 10), true);
  assert.equal(odds.draws, 2);

  const picker = new RandomStreams(0).register("scheduler");
  assert.equal(picker.pick(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]), "a");
});

test("the bounded draws refuse invalid arguments", () => {
  const stream = new RandomStreams(0).register("scheduler");
  for (const bound of [0, -1, 1.5, 4294967297]) {
    assert.throws(() => stream.nextBelow(bound), RangeError);
  }
  assert.throws(() => stream.nextInRange(2, 1), RangeError);
  assert.throws(() => stream.chance(3, 2), RangeError);
  assert.throws(() => stream.pick([]), RangeError);
  assert.equal(stream.draws, 0);
});
