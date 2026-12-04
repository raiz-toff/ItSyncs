/**
 * The ambient guard (rule K5). While a run is active, every source of real time, real randomness
 * and host scheduling throws. The guard is synchronous, so the host's event loop, and Node's test
 * runner with it, can never observe the replaced globals.
 */

// Held from load time, so that code inside a run cannot break the restore by replacing them.
const { defineProperty, getOwnPropertyDescriptor } = Object;
const { deleteProperty } = Reflect;

interface Target {
  readonly owner: object;
  readonly key: string;
  readonly name: string;
}

function globalTarget(key: string): Target {
  return { owner: globalThis, key, name: key };
}

// Only owners and keys are named here. Reading a lazy global such as `fetch` would load it.
const TARGETS: readonly Target[] = [
  globalTarget("Date"),
  { owner: Math, key: "random", name: "Math.random" },
  globalTarget("performance"),
  globalTarget("setTimeout"),
  globalTarget("setInterval"),
  globalTarget("setImmediate"),
  globalTarget("clearTimeout"),
  globalTarget("clearInterval"),
  globalTarget("clearImmediate"),
  globalTarget("queueMicrotask"),
  globalTarget("fetch"),
  globalTarget("crypto"),
  { owner: process, key: "hrtime", name: "process.hrtime" },
];

/** Thrown when code touches a forbidden global during a run. */
export class AmbientAccessError extends Error {
  override readonly name = "AmbientAccessError";
  readonly ambient: string;

  constructor(ambient: string) {
    super(`${ambient} is not available during a simulation run (rule K5)`);
    this.ambient = ambient;
  }
}

/** Thrown when the guard itself is misused or cannot do its job. */
export class AmbientGuardError extends Error {
  override readonly name = "AmbientGuardError";
}

/** A stand-in that throws on every call, construction and property operation. */
function forbidden(name: string): unknown {
  const refuse = (): never => {
    throw new AmbientAccessError(name);
  };
  // The target is a class because a proxy can only trap `new` on a constructible target.
  return new Proxy(class {}, {
    apply: refuse,
    construct: refuse,
    // Symbol reads stay harmless, so that printing a failed assertion cannot throw from here.
    get: (target, key) => (typeof key === "symbol" ? Reflect.get(target, key) : refuse()),
    set: refuse,
    has: refuse,
    deleteProperty: refuse,
    defineProperty: refuse,
    getOwnPropertyDescriptor: refuse,
    ownKeys: refuse,
  });
}

interface Saved {
  readonly target: Target;
  readonly descriptor: PropertyDescriptor | undefined;
}

function restore(saved: readonly Saved[]): void {
  const failed: string[] = [];
  for (const { target, descriptor } of [...saved].reverse()) {
    try {
      if (descriptor === undefined) deleteProperty(target.owner, target.key);
      else defineProperty(target.owner, target.key, descriptor);
    } catch {
      failed.push(target.name);
    }
  }
  if (failed.length > 0) throw new AmbientGuardError(`could not restore ${failed.join(", ")}`);
}

function install(): Saved[] {
  const saved: Saved[] = [];
  try {
    for (const target of TARGETS) {
      const descriptor = getOwnPropertyDescriptor(target.owner, target.key);
      defineProperty(target.owner, target.key, {
        configurable: true,
        enumerable: descriptor?.enumerable ?? false,
        writable: false,
        value: forbidden(target.name),
      });
      saved.push({ target, descriptor });
    }
  } catch (cause) {
    restore(saved);
    throw new AmbientGuardError("could not install the ambient guard", { cause });
  }
  return saved;
}

let active = false;

/** True while `withAmbientGuard` is running its callback. */
export function isAmbientGuardActive(): boolean {
  return active;
}

/**
 * Runs `run` with the forbidden globals replaced, and restores them exactly before returning or
 * throwing. `run` must be synchronous, because the guard cannot cover code that resumes later.
 */
export function withAmbientGuard<T>(run: () => T): T {
  if (active) throw new AmbientGuardError("the ambient guard is already active");
  const saved = install();
  active = true;
  let result: T;
  try {
    result = run();
  } finally {
    active = false;
    restore(saved);
  }
  const then = (result as { then?: unknown } | null | undefined)?.then;
  if (typeof then === "function") {
    // The run has failed either way, so a rejection must not surface later as an unhandled one.
    then.call(result, undefined, () => {});
    throw new AmbientGuardError("a guarded run must be synchronous, but it returned a thenable");
  }
  return result;
}
