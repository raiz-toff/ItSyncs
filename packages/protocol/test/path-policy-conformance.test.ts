import assert from "node:assert/strict";
import { test } from "node:test";
import type { CanonicalKey, PathPolicy, VaultPath } from "#src/index.js";
import {
  ASCII_PATH_VECTORS,
  createHarness,
  failedKitCases,
  runPathPolicyConformance,
  ScriptedPathPolicy,
} from "#src/testing/index.js";

const path = (text: string): VaultPath => text as VaultPath;

function run(make: () => PathPolicy) {
  return runPathPolicyConformance(
    createHarness<PathPolicy>({ make, reopen: (policy) => policy }),
    ASCII_PATH_VECTORS,
  );
}

test("ScriptedPathPolicy passes the kit with the ASCII vectors", async () => {
  const report = await run(() => new ScriptedPathPolicy());
  assert.equal(report.cases.length, 9);
});

test("ScriptedPathPolicy rejects scripted paths and anything containing ..", () => {
  const policy = new ScriptedPathPolicy({ rejected: ["Blocked/File.md"] });
  assert.equal(policy.check(path("blocked/file.md")).ok, false);
  assert.equal(policy.check(path("a..b.md")).ok, false);
  assert.equal(policy.check(path("fine.md")).ok, true);
});

test("ScriptedPathPolicy lower-cases ASCII alone", () => {
  const policy = new ScriptedPathPolicy();
  assert.equal(policy.canonicalKey(path("ÉA.md")), "Éa.md");
});

test("ScriptedPathPolicy scripts the synced set", () => {
  const policy = new ScriptedPathPolicy({ outsideSyncedSet: ["private"] });
  assert.equal(policy.inSyncedSet(path("Private/a.md")), false);
  assert.equal(policy.inSyncedSet(path("private")), false);
  assert.equal(policy.inSyncedSet(path("privateer/a.md")), true);
});

/** Each entry breaks one rule, and names a case that must catch it. */
const FAULTS: readonly { name: string; make: () => PathPolicy; caughtBy: string }[] = [
  {
    name: "accepts a path that escapes the vault",
    make: () =>
      new (class extends ScriptedPathPolicy {
        override check(): { ok: true } {
          return { ok: true };
        }
      })(),
    caughtBy: "a path that escapes the vault is always rejected",
  },
  {
    name: "keeps escaping paths in the synced set",
    make: () =>
      new (class extends ScriptedPathPolicy {
        override inSyncedSet(): boolean {
          return true;
        }
      })(),
    caughtBy: "a path that escapes the vault is always rejected",
  },
  {
    name: "does not fold case in the canonical key",
    make: () =>
      new (class extends ScriptedPathPolicy {
        override canonicalKey(p: VaultPath): CanonicalKey {
          return p as unknown as CanonicalKey;
        }
      })(),
    caughtBy: "canonical keys match the vectors",
  },
  {
    name: "compares spelling in sameKey while folding case in the key",
    make: () =>
      new (class extends ScriptedPathPolicy {
        override sameKey(a: VaultPath, b: VaultPath): boolean {
          return a === b;
        }
      })(),
    caughtBy: "sameKey equals comparing canonical keys",
  },
  {
    name: "treats a shared name prefix as an ancestor",
    make: () =>
      new (class extends ScriptedPathPolicy {
        override isAncestor(a: VaultPath, d: VaultPath): boolean {
          return this.canonicalKey(d).startsWith(this.canonicalKey(a)) && a !== d;
        }
      })(),
    caughtBy: "isAncestor matches the vectors and is false for equal paths",
  },
  {
    name: "calls a path its own ancestor",
    make: () =>
      new (class extends ScriptedPathPolicy {
        override isAncestor(a: VaultPath, d: VaultPath): boolean {
          return a === d || super.isAncestor(a, d);
        }
      })(),
    caughtBy: "isAncestor matches the vectors and is false for equal paths",
  },
  {
    name: "sees only the immediate parent as an ancestor",
    make: () =>
      new (class extends ScriptedPathPolicy {
        override isAncestor(a: VaultPath, d: VaultPath): boolean {
          const key = this.canonicalKey(d);
          return key.slice(0, key.lastIndexOf("/")) === this.canonicalKey(a);
        }
      })(),
    caughtBy: "isAncestor matches the vectors and is false for equal paths",
  },
  {
    name: "breaks transitivity on a pair the vectors do not list",
    make: () =>
      new (class extends ScriptedPathPolicy {
        override isAncestor(a: VaultPath, d: VaultPath): boolean {
          const skipped = a === "notes" && this.canonicalKey(d) === "notes/sub/file-1_x.md";
          return !skipped && super.isAncestor(a, d);
        }
      })(),
    caughtBy: "isAncestor is transitive",
  },
  {
    name: "takes a path of another name for a folder above a path the vectors do not list",
    make: () =>
      new (class extends ScriptedPathPolicy {
        override isAncestor(a: VaultPath, d: VaultPath): boolean {
          return (a === "a-b.md" && d === "a/b.md") || super.isAncestor(a, d);
        }
      })(),
    caughtBy: "isAncestor goes by the keys of the folders above a path",
  },
  {
    name: "gives a different key on each call",
    make: () => {
      let calls = 0;
      return new (class extends ScriptedPathPolicy {
        override canonicalKey(p: VaultPath): CanonicalKey {
          calls++;
          return `${super.canonicalKey(p)}${calls > 400 ? "!" : ""}` as CanonicalKey;
        }
      })();
    },
    caughtBy: "every method is pure and deterministic",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a policy that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => run(fault.make));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
