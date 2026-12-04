import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  AmbientAccessError,
  AmbientGuardError,
  isAmbientGuardActive,
  withAmbientGuard,
} from "#src/ambient-guard.js";

const OWNERS: readonly (readonly [object, string])[] = [
  [globalThis, "Date"],
  [Math, "random"],
  [globalThis, "performance"],
  [globalThis, "setTimeout"],
  [globalThis, "setInterval"],
  [globalThis, "setImmediate"],
  [globalThis, "clearTimeout"],
  [globalThis, "clearInterval"],
  [globalThis, "clearImmediate"],
  [globalThis, "queueMicrotask"],
  [globalThis, "fetch"],
  [globalThis, "crypto"],
  [process, "hrtime"],
];

function descriptors(): (PropertyDescriptor | undefined)[] {
  return OWNERS.map(([owner, key]) => Object.getOwnPropertyDescriptor(owner, key));
}

// Taken before any test runs. A snapshot taken after an earlier guarded run would already hold
// whatever that run failed to restore, and the comparison would pass.
const PRISTINE = descriptors();

function assertRestored(): void {
  const after = descriptors();
  OWNERS.forEach(([, key], index) => {
    const was = PRISTINE[index] as PropertyDescriptor;
    const now = after[index] as PropertyDescriptor;
    assert.ok(now !== undefined, `${key} exists`);
    // Identity, not structure: an accessor must come back as the same getter and setter.
    assert.equal(now.value, was.value, `${key} value`);
    assert.equal(now.get, was.get, `${key} getter`);
    assert.equal(now.set, was.set, `${key} setter`);
    assert.equal(now.writable, was.writable, `${key} writable`);
    assert.equal(now.enumerable, was.enumerable, `${key} enumerable`);
    assert.equal(now.configurable, was.configurable, `${key} configurable`);
  });
}

type Probe = readonly [ambient: string, label: string, use: () => unknown];

const PROBES: readonly Probe[] = [
  ["Date", "new Date()", () => new Date()],
  ["Date", "Date()", () => Date()],
  ["Date", "Date.now()", () => Date.now()],
  ["Date", "Date.parse()", () => Date.parse("2026-01-01")],
  ["Date", "Date.UTC()", () => Date.UTC(2026, 0)],
  ["Math.random", "Math.random()", () => Math.random()],
  ["performance", "performance.now()", () => performance.now()],
  ["performance", "performance.timeOrigin", () => performance.timeOrigin],
  ["setTimeout", "setTimeout()", () => setTimeout(() => {}, 0)],
  ["setInterval", "setInterval()", () => setInterval(() => {}, 1)],
  ["setImmediate", "setImmediate()", () => setImmediate(() => {})],
  ["clearTimeout", "clearTimeout()", () => clearTimeout(undefined)],
  ["clearInterval", "clearInterval()", () => clearInterval(undefined)],
  ["clearImmediate", "clearImmediate()", () => clearImmediate(undefined)],
  ["fetch", "fetch()", () => fetch("data:text/plain,blocked")],
  ["crypto", "crypto.randomUUID()", () => crypto.randomUUID()],
  ["crypto", "crypto.getRandomValues()", () => crypto.getRandomValues(new Uint8Array(4))],
  ["crypto", "crypto.subtle", () => crypto.subtle],
  ["process.hrtime", "process.hrtime()", () => process.hrtime()],
  ["process.hrtime", "process.hrtime.bigint()", () => process.hrtime.bigint()],
  ["queueMicrotask", "queueMicrotask()", () => queueMicrotask(() => {})],
];

for (const [ambient, label, use] of PROBES) {
  test(`K5: ${label} throws during a run`, () => {
    const caught = withAmbientGuard(() => {
      try {
        use();
        return undefined;
      } catch (error) {
        return error;
      }
    });
    assert.ok(caught instanceof AmbientAccessError, `${label} threw ${String(caught)}`);
    assert.equal(caught.ambient, ambient);
  });
}

test("Date works after a run", () => {
  withAmbientGuard(() => {});
  assert.equal(typeof Date.now(), "number");
  assert.equal(new Date(0).toISOString(), "1970-01-01T00:00:00.000Z");
  assert.ok(new Date(0) instanceof Date);
});

test("Math.random works after a run", () => {
  withAmbientGuard(() => {});
  const value = Math.random();
  assert.ok(value >= 0 && value < 1);
});

test("performance works after a run", () => {
  withAmbientGuard(() => {});
  assert.equal(typeof performance.now(), "number");
});

test("timers work after a run", async () => {
  withAmbientGuard(() => {});
  await new Promise((resolve) => setTimeout(resolve, 1));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => {
    const interval = setInterval(() => {
      clearInterval(interval);
      resolve();
    }, 1);
  });
  clearTimeout(setTimeout(() => assert.fail("a cleared timer fired"), 0));
  clearImmediate(setImmediate(() => assert.fail("a cleared immediate fired")));
});

test("fetch works after a run", async () => {
  withAmbientGuard(() => {});
  // A data URL exercises the real fetch without touching the network.
  const response = await fetch("data:text/plain,restored");
  assert.equal(await response.text(), "restored");
});

test("crypto works after a run", async () => {
  withAmbientGuard(() => {});
  assert.match(crypto.randomUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4/);
  assert.equal(crypto.getRandomValues(new Uint8Array(4)).length, 4);
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array());
  assert.equal(digest.byteLength, 32);
});

test("process.hrtime works after a run", () => {
  withAmbientGuard(() => {});
  assert.equal(process.hrtime().length, 2);
  assert.equal(typeof process.hrtime.bigint(), "bigint");
});

test("queueMicrotask works after a run", async () => {
  withAmbientGuard(() => {});
  await new Promise<void>((resolve) => queueMicrotask(resolve));
});

test("the guard restores every property descriptor exactly", () => {
  withAmbientGuard(() => {
    assert.notEqual(Object.getOwnPropertyDescriptor(globalThis, "Date")?.value, PRISTINE[0]?.value);
  });
  assertRestored();
});

test("the guard keeps global key order", () => {
  const before = Object.getOwnPropertyNames(globalThis);
  withAmbientGuard(() => {});
  assert.deepEqual(Object.getOwnPropertyNames(globalThis), before);
});

test("the guard restores everything after the run throws", () => {
  const failure = new Error("run failed");
  assert.throws(
    () =>
      withAmbientGuard(() => {
        throw failure;
      }),
    (error) => error === failure,
  );
  assertRestored();
  assert.equal(isAmbientGuardActive(), false);
});

test("the guard restores everything after an ambient access escapes the run", () => {
  assert.throws(() => withAmbientGuard(() => Date.now()), AmbientAccessError);
  assertRestored();
});

test("the guard restores globals that the run overwrote or deleted", () => {
  withAmbientGuard(() => {
    Object.defineProperty(globalThis, "Date", { configurable: true, value: "replaced" });
    Object.defineProperty(Math, "random", { configurable: true, value: () => 0.5 });
    Reflect.deleteProperty(globalThis, "setTimeout");
    Reflect.deleteProperty(process, "hrtime");
  });
  assertRestored();
});

test("the guard removes a global that did not exist before the run", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "fetch") as PropertyDescriptor;
  Reflect.deleteProperty(globalThis, "fetch");
  try {
    const caught = withAmbientGuard(() => {
      try {
        return fetch("data:text/plain,absent");
      } catch (error) {
        return error;
      }
    });
    assert.ok(caught instanceof AmbientAccessError);
    assert.equal(Object.getOwnPropertyDescriptor(globalThis, "fetch"), undefined);
  } finally {
    Object.defineProperty(globalThis, "fetch", original);
  }
});

test("a guarded run returns its value and reports that it is active", () => {
  assert.equal(isAmbientGuardActive(), false);
  assert.equal(
    withAmbientGuard(() => (isAmbientGuardActive() ? "active" : "inactive")),
    "active",
  );
  assert.equal(isAmbientGuardActive(), false);
});

test("a nested guard is refused and the outer guard stays in force", () => {
  withAmbientGuard(() => {
    assert.throws(() => withAmbientGuard(() => {}), AmbientGuardError);
    assert.equal(isAmbientGuardActive(), true);
    assert.throws(() => Date.now(), AmbientAccessError);
  });
  assertRestored();
});

test("an asynchronous run is refused and everything is restored", async () => {
  assert.throws(() => withAmbientGuard(async () => {}), AmbientGuardError);
  assert.throws(() => withAmbientGuard(() => Promise.reject(new Error("late"))), AmbientGuardError);
  assertRestored();
  // An unhandled rejection would fail this test file once the queue has drained.
  await new Promise((resolve) => setImmediate(resolve));
});

test("the guard can be installed again after a run", () => {
  for (let round = 0; round < 3; round++) {
    assert.throws(() => withAmbientGuard(() => Math.random()), AmbientAccessError);
    assert.equal(typeof Math.random(), "number");
  }
});

test("a timer started before a run fires normally after it", async () => {
  let fired = false;
  const timer = new Promise<void>((resolve) => {
    setTimeout(() => {
      fired = true;
      resolve();
    }, 1);
  });
  withAmbientGuard(() => {
    const until = 200000;
    let spin = 0;
    while (spin < until) spin++;
  });
  assert.equal(fired, false);
  await timer;
  assert.equal(fired, true);
});

test("the test runner keeps working around guarded subtests", { timeout: 10000 }, async (t) => {
  await t.test("a passing guarded subtest", () => {
    withAmbientGuard(() => {});
  });
  await t.test("a guarded failure is reported as an ordinary failure", () => {
    assert.throws(() =>
      withAmbientGuard(() => {
        assert.equal(1, 2);
      }),
    );
  });
  await t.test(
    "concurrent subtests see real globals between runs",
    { concurrency: 4 },
    async (s) => {
      const rounds = Array.from({ length: 8 }, (_, index) =>
        s.test(`round ${index}`, async () => {
          withAmbientGuard(() => {});
          await new Promise((resolve) => setImmediate(resolve));
          assert.equal(typeof Date.now(), "number");
        }),
      );
      await Promise.all(rounds);
    },
  );
});

test("a guard that cannot install rolls back what it replaced", () => {
  const moduleUrl = new URL("../src/ambient-guard.js", import.meta.url).href;
  // process.hrtime is the last target, so every other global has been replaced when it fails.
  const script = `
    const { withAmbientGuard, isAmbientGuardActive } = await import(${JSON.stringify(moduleUrl)});
    const realDate = Date;
    const realRandom = Math.random;
    Object.defineProperty(process, "hrtime", {
      value: process.hrtime, configurable: false, writable: false,
    });
    let name = "none";
    try {
      withAmbientGuard(() => process.exit(3));
    } catch (error) {
      name = error.name;
    }
    if (name !== "AmbientGuardError") process.exit(4);
    if (Date !== realDate || Math.random !== realRandom) process.exit(5);
    if (typeof Date.now() !== "number" || isAmbientGuardActive()) process.exit(6);
  `;
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env,
  });
  assert.equal(result.status, 0, result.stderr);
});
