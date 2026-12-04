/** The pause of a full device: what counts as full, how long it waits, and what ends it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_ASSUMPTIONS } from "#src/assumptions.js";
import {
  type DiskFull,
  FIRST_FULL_WAIT_MS,
  FULL_CALM_MS,
  FULL_GROWN_BYTES,
  FULL_LOOK_MS,
  FullPause,
  fullSource,
  LAST_FULL_WAIT_MS,
  saysFull,
  VaultFullError,
} from "#src/disk-full.js";
import { FakeClock } from "#src/testing/index.js";
import { idle } from "./support.js";

const COMMIT = { source: "store", effect: "device-commit", bytes: null } as const;
const APPLY = { source: "vault", effect: "vault-apply", bytes: null } as const;

function rig(freeSpace?: () => number | null | Promise<number | null>) {
  const clock = new FakeClock(idle, 1_000_000);
  const shown: (DiskFull | null)[] = [];
  const tries: number[] = [];
  const pause: FullPause = new FullPause({
    clock,
    ...(freeSpace === undefined ? {} : { freeSpace }),
    resume: () => tries.push(clock.nowMs()),
    changed: (full) => shown.push(full),
  });
  return { clock, pause, shown, tries };
}

test("only an error that says so is a full disk", () => {
  const says = (error: unknown): boolean => saysFull(error, DEFAULT_ASSUMPTIONS);
  const coded = (code: string, message: string): Error =>
    Object.assign(new Error(message), { code });
  assert.ok(says(coded("ENOSPC", "ENOSPC: no space left on device, write")));
  assert.ok(says(coded("EDQUOT", "EDQUOT: disk quota exceeded, write")));
  assert.ok(says(new Error("write failed: ENOSPC (No space left on device)")));
  assert.ok(says(new Error("Error Domain=NSCocoaErrorDomain Code=640 “Volume voll.”")));
  assert.ok(says(Object.assign(new Error("x"), { name: "QuotaExceededError" })));
  assert.ok(says(coded("OS-PLUG-FILE-0013", "There was not enough space")));
  assert.ok(says(new VaultFullError()));
  // A file's own name says nothing about the disk.
  assert.ok(!says(coded("EACCES", "EACCES: permission denied, open 'no space left on device.md'")));
  assert.ok(!says(new Error('cannot open "ENOSPC.md"')));
  assert.ok(!says(new Error("File already exists.")));
  for (const error of [null, undefined, "ENOSPC", 28, {}]) assert.ok(!says(error));
});

test("a store error is full by its type, and any other error is not", () => {
  assert.equal(fullSource(Object.assign(new Error("x"), { failure: "full" })), "store");
  assert.equal(fullSource(Object.assign(new Error("x"), { failure: "aborted" })), null);
  assert.equal(fullSource(new VaultFullError(3)), "vault");
  assert.equal(fullSource(new Error("the disk is full")), null);
});

test("the waits double to the longest, hold one timer, and start anew after a calm time", async () => {
  const { clock, pause, tries } = rig();
  const waits = [];
  for (let n = 0; n < 8; n++) {
    waits.push(pause.refused(COMMIT));
    assert.equal(clock.pending, 1);
    const before = tries.length;
    await clock.run((waits.at(-1) as number) - 1);
    assert.equal(tries.length, before, "not early");
    await clock.run(1);
    assert.equal(tries.length, before + 1);
    assert.equal(clock.pending, 0, "a try holds no timer");
  }
  assert.deepEqual(
    waits.map((wait) => wait / FIRST_FULL_WAIT_MS),
    [1, 2, 4, 8, 16, 30, 30, 30],
  );
  await clock.run(FULL_CALM_MS - 1);
  assert.equal(pause.refused(COMMIT), LAST_FULL_WAIT_MS);
  await clock.run(LAST_FULL_WAIT_MS + FULL_CALM_MS);
  assert.equal(pause.refused(COMMIT), FIRST_FULL_WAIT_MS);
});

test("a proof is a write of the same kind, and as large where the size is known", () => {
  const { pause, shown } = rig();
  pause.refused({ source: "store", effect: "stage-content", bytes: 100 });
  pause.refused(APPLY);
  pause.succeeded("device-commit", null);
  pause.succeeded("stage-content", 99);
  assert.deepEqual(pause.view?.sources, ["store", "vault"]);
  pause.succeeded("stage-content", 100);
  assert.deepEqual(pause.view?.sources, ["vault"]);
  pause.succeeded("vault-apply", null);
  assert.equal(pause.view, null);
  assert.equal(shown.at(-1), null);
  const said = shown.length;
  pause.succeeded("vault-apply", null);
  pause.quiet();
  assert.equal(shown.length, said, "said once");
});

test("a refused open is proven by a commit, not by an open", () => {
  const { pause } = rig();
  pause.refused({ source: "store", effect: "load-durable", bytes: null });
  pause.succeeded("load-durable", null);
  assert.notEqual(pause.view, null);
  pause.succeeded("device-commit", null);
  assert.equal(pause.view, null);
  // What a start puts back in the vault is proven by that start.
  pause.refused({ source: "vault", effect: "load-durable", bytes: 4 });
  pause.succeeded("load-durable", null);
  assert.equal(pause.view, null);
});

test("what is shown names every source, the first moment and the largest size", async () => {
  const { clock, pause, shown } = rig();
  const sinceMs = clock.wallMs();
  pause.refused({ source: "store", effect: "stage-content", bytes: 70 });
  await clock.run(FIRST_FULL_WAIT_MS);
  assert.equal(shown.at(-1)?.trying, true);
  pause.refused({ source: "vault", effect: "vault-apply", bytes: 30 });
  assert.deepEqual(pause.view, {
    sources: ["store", "vault"],
    sinceMs,
    neededBytes: 70,
    trying: false,
  });
});

test("growing room is tried within a look, and the same room never twice", async () => {
  let free = 10_000;
  const { clock, pause, tries } = rig(() => free);
  pause.refused(COMMIT);
  await clock.run(FIRST_FULL_WAIT_MS);
  assert.equal(tries.length, 1);
  for (let n = 0; n < 4; n++) {
    pause.refused(COMMIT);
    await clock.run(FIRST_FULL_WAIT_MS * 2 ** (n + 1));
  }
  assert.equal(tries.length, 5);
  const wait = pause.refused(COMMIT);
  assert.equal(wait, LAST_FULL_WAIT_MS);
  await clock.run(wait / 4);
  assert.equal(tries.length, 5);
  free += FULL_GROWN_BYTES - 1;
  await clock.run(2 * FULL_LOOK_MS);
  assert.equal(tries.length, 5, "too little more");
  free += 1;
  await clock.run(FULL_LOOK_MS);
  assert.equal(tries.length, 6);
  pause.refused(COMMIT);
  await clock.run(LAST_FULL_WAIT_MS - 1);
  assert.equal(tries.length, 6, "the new room was tried already");
});

test("a guess of too little room holds a try back, but never past the longest wait", async () => {
  const { clock, pause, tries } = rig(() => 99);
  pause.refused({ source: "store", effect: "stage-content", bytes: 100 });
  pause.hide();
  await clock.run(FIRST_FULL_WAIT_MS);
  pause.show();
  await clock.settle();
  assert.equal(tries.length, 0, "a return does not try it either");
  let waited = 0;
  while (tries.length === 0 && waited < 4 * LAST_FULL_WAIT_MS) {
    await clock.run(FULL_LOOK_MS);
    waited += FULL_LOOK_MS;
  }
  assert.equal(tries.length, 1);
  assert.ok(waited <= 2 * LAST_FULL_WAIT_MS + FIRST_FULL_WAIT_MS, `${waited} ms`);
});

test("free space that throws, hangs or is not known changes nothing", async () => {
  const answers: (() => number | null | Promise<number | null>)[] = [
    () => null,
    () => Promise.reject(new Error("no")),
    () => {
      throw new Error("no");
    },
  ];
  for (const answer of answers) {
    const { clock, pause, tries } = rig(answer);
    pause.refused(COMMIT);
    await clock.run(FIRST_FULL_WAIT_MS);
    assert.equal(tries.length, 1);
  }
});

test("a free space that never answers does not stop the waiting for ever", async () => {
  const { clock, pause, tries } = rig(() => new Promise(() => {}));
  pause.refused(COMMIT);
  await clock.run(LAST_FULL_WAIT_MS);
  assert.ok(tries.length >= 1);
});

test("hidden there is no timer, the return tries after a minute, and toggling does not spin", async () => {
  const { clock, pause, tries } = rig();
  pause.refused(COMMIT);
  for (let n = 0; n < 50; n++) {
    pause.hide();
    assert.equal(clock.pending, 0);
    pause.show();
    await clock.run(100);
  }
  assert.equal(tries.length, 0);
  pause.hide();
  await clock.run(10 * LAST_FULL_WAIT_MS);
  assert.equal(tries.length, 0);
  pause.show();
  await clock.settle();
  assert.equal(tries.length, 1);
});

test("the user's try is at once, once for each refusal, and after the end there is none", async () => {
  const { clock, pause, tries, shown } = rig();
  pause.tryNow();
  assert.equal(tries.length, 0, "nothing is paused");
  pause.refused(COMMIT);
  pause.tryNow();
  pause.tryNow();
  assert.equal(tries.length, 1, "one try is under way");
  pause.refused(COMMIT);
  pause.end();
  pause.tryNow();
  pause.show();
  await clock.run(LAST_FULL_WAIT_MS);
  assert.equal(tries.length, 1);
  assert.equal(shown.at(-1), null);
  assert.equal(clock.pending, 0);
  assert.equal(pause.refused(COMMIT), FIRST_FULL_WAIT_MS);
});
