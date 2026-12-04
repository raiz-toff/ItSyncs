import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  MergeInput,
  MergePolicy,
  MergeResult,
  ValidationResult,
  VaultPath,
} from "#src/index.js";
import { utf8Encode } from "#src/index.js";
import {
  createHarness,
  failedKitCases,
  type MergePolicySubject,
  runMergePolicyConformance,
  ScriptedMergePolicy,
  settleMerge,
} from "#src/testing/index.js";

const path = (text: string): VaultPath => text as VaultPath;
const input = (at: string, device: string): MergeInput => ({
  path: path(at),
  base: utf8Encode("base"),
  device: utf8Encode(device),
  server: utf8Encode("server"),
});

const MERGEABLE = input("notes/a.md", "device");
const OPAQUE = input("image.png", "device");
const CONFLICTING = input("notes/b.md", "other");
const THROWING = input("notes/c.md", "other");
const MERGED = utf8Encode("merged");

function scripted(): ScriptedMergePolicy {
  return new ScriptedMergePolicy({
    opaquePaths: [OPAQUE.path],
    merges: [
      { input: MERGEABLE, result: { kind: "merged", content: MERGED } },
      // A script for an opaque path must never be honoured.
      { input: OPAQUE, result: { kind: "merged", content: MERGED } },
      { input: CONFLICTING, result: { kind: "conflict", reason: "both-changed" } },
      { input: THROWING, result: { kind: "throw", message: "merge engine failed" } },
    ],
  });
}

function run(make: () => MergePolicy) {
  return runMergePolicyConformance(
    createHarness<MergePolicySubject>({
      make: () => ({
        policy: make(),
        mergeable: [MERGEABLE],
        opaque: [OPAQUE],
        failing: [CONFLICTING, THROWING],
      }),
      reopen: (subject) => subject,
    }),
  );
}

test("ScriptedMergePolicy passes the kit", async () => {
  const report = await run(scripted);
  assert.equal(report.cases.length, 5);
});

test("an unscripted merge is a conflict and unscripted content is accepted", async () => {
  const policy = scripted();
  assert.equal((await policy.merge(input("new.md", "x"))).kind, "conflict");
  assert.deepEqual(policy.validate({ path: path("new.md"), content: MERGED }), {
    kind: "accepted",
  });
});

test("a scripted merge is keyed by path and all three content hashes", () => {
  const policy = scripted();
  assert.equal(policy.merge(MERGEABLE).kind, "merged");
  assert.equal(policy.merge({ ...MERGEABLE, base: utf8Encode("other") }).kind, "conflict");
  assert.equal(policy.merge({ ...MERGEABLE, device: utf8Encode("other") }).kind, "conflict");
  assert.equal(policy.merge({ ...MERGEABLE, server: utf8Encode("other") }).kind, "conflict");
  assert.equal(policy.merge({ ...MERGEABLE, path: path("x.md") }).kind, "conflict");
});

test("a scenario can script a validator that rejects merge output (SP-067, SP-068)", () => {
  const policy = new ScriptedMergePolicy({
    merges: [{ input: MERGEABLE, result: { kind: "merged", content: MERGED } }],
    validations: [
      { path: MERGEABLE.path, content: MERGED, result: { kind: "rejected", reason: "invalid" } },
    ],
  });
  assert.deepEqual(policy.validate({ path: MERGEABLE.path, content: MERGED }), {
    kind: "rejected",
    reason: "invalid",
  });
});

test("settleMerge turns an exception into a conflict", async () => {
  const result = await settleMerge(scripted(), THROWING);
  assert.deepEqual(result, { kind: "conflict", reason: "merge engine failed" });
});

class Wrapped implements MergePolicy {
  readonly id: string = "faulty";
  readonly inner: ScriptedMergePolicy = scripted();
  mergeability(p: VaultPath): "mergeable" | "opaque" {
    return this.inner.mergeability(p);
  }
  merge(i: MergeInput): MergeResult {
    return this.inner.merge(i);
  }
  validate(i: { path: VaultPath; content: Uint8Array }): ValidationResult {
    return this.inner.validate(i);
  }
}

/** Each entry breaks one rule, and names a case that must catch it. */
const FAULTS: readonly { name: string; make: () => MergePolicy; caughtBy: string }[] = [
  {
    name: "merges an opaque path",
    make: () =>
      new (class extends Wrapped {
        override merge(i: MergeInput): MergeResult {
          return i.path === OPAQUE.path
            ? { kind: "merged", content: Uint8Array.from(MERGED) }
            : super.merge(i);
        }
      })(),
    caughtBy: "rule 2: merge for an opaque path returns conflict",
  },
  {
    name: "returns merged content that its own validator rejects",
    make: () =>
      new (class extends Wrapped {
        override validate(): ValidationResult {
          return { kind: "rejected", reason: "never valid" };
        }
      })(),
    caughtBy: "rule 3: content that merge returns is accepted by validate",
  },
  {
    name: "gives a different merge each time",
    make: () => {
      let calls = 0;
      return new (class extends Wrapped {
        override merge(i: MergeInput): MergeResult {
          const result = super.merge(i);
          calls++;
          return result.kind === "merged"
            ? { kind: "merged", content: utf8Encode(`merged-${calls}`) }
            : result;
        }
      })();
    },
    caughtBy: "rule 1: merge and validate are deterministic and leave their inputs alone",
  },
  {
    name: "returns its own buffer, so a caller can corrupt later merges",
    make: () => {
      const shared = Uint8Array.from(MERGED);
      return new (class extends Wrapped {
        override merge(i: MergeInput): MergeResult {
          const result = super.merge(i);
          return result.kind === "merged" ? { kind: "merged", content: shared } : result;
        }
      })();
    },
    caughtBy: "rule 1: merge and validate are deterministic and leave their inputs alone",
  },
  {
    name: "writes into the caller's input",
    make: () =>
      new (class extends Wrapped {
        override merge(i: MergeInput): MergeResult {
          i.device.fill(0);
          return super.merge(i);
        }
      })(),
    caughtBy: "rule 1: merge and validate are deterministic and leave their inputs alone",
  },
  {
    name: "turns a failed merge into empty merged content",
    make: () =>
      new (class extends Wrapped {
        override merge(i: MergeInput): MergeResult {
          try {
            const result = super.merge(i);
            return result.kind === "conflict"
              ? { kind: "merged", content: new Uint8Array(0) }
              : result;
          } catch {
            return { kind: "merged", content: new Uint8Array(0) };
          }
        }
      })(),
    caughtBy: "rule 4: a failure to merge is a conflict, and an exception counts as one",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a policy that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => run(fault.make));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
