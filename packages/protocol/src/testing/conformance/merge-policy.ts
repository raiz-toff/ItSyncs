import type { VaultPath } from "../../ids.js";
import type { MergeInput, MergePolicy, MergeResult } from "../../ports/index.js";
import { cloneData } from "../clone.js";
import { type ConformanceHarness, type KitReport, runKit } from "./harness.js";

export interface MergePolicySubject {
  readonly policy: MergePolicy;
  /** Inputs the policy merges. At least one must return `merged`. */
  readonly mergeable: readonly MergeInput[];
  /** Inputs on paths the policy reports as `opaque`. */
  readonly opaque: readonly MergeInput[];
  /** Inputs the policy cannot merge, by a `conflict` result or by throwing. */
  readonly failing: readonly MergeInput[];
}

/** Rule 4 as a caller applies it: an exception counts as `conflict`. */
export async function settleMerge(policy: MergePolicy, input: MergeInput): Promise<MergeResult> {
  try {
    return await policy.merge(input);
  } catch (error) {
    return { kind: "conflict", reason: error instanceof Error ? error.message : "merge threw" };
  }
}

/** Rules 1 to 4 of table-h-interfaces section 3. */
export function runMergePolicyConformance(
  harness: ConformanceHarness<MergePolicySubject>,
): Promise<KitReport> {
  const { assert } = harness;
  const samples = (s: MergePolicySubject): MergeInput[] => [
    ...s.mergeable,
    ...s.opaque,
    ...s.failing,
  ];
  return runKit(harness, "MergePolicy", {
    "the policy names itself and classifies paths the same way every time": async () => {
      const subject = await harness.make();
      assert.ok(subject.policy.id.length > 0, "the policy has an id");
      for (const input of samples(subject)) {
        const first = subject.policy.mergeability(input.path);
        assert.ok(first === "mergeable" || first === "opaque", `${input.path} is classified`);
        assert.equal(subject.policy.mergeability(input.path), first, `${input.path} is stable`);
      }
    },
    "rule 1: merge and validate are deterministic and leave their inputs alone": async () => {
      const subject = await harness.make();
      const other = await harness.make();
      for (const [index, input] of samples(subject).entries()) {
        const before = cloneData(input);
        const first = await settleMerge(subject.policy, input);
        assert.deepEqual(input, before, `merge left input ${index} unchanged`);
        // A caller may reuse the returned buffer, which must not change a later answer.
        const expected = cloneData(first);
        if (first.kind === "merged") first.content.fill(0xff);
        const second = await settleMerge(subject.policy, input);
        assert.deepEqual(second, expected, `input ${index} merges the same way twice`);
        const fresh = samples(other)[index] as MergeInput;
        assert.deepEqual(
          await settleMerge(other.policy, fresh),
          expected,
          `input ${index} merges the same way on another instance`,
        );
        if (expected.kind !== "merged") continue;
        const content = { path: input.path, content: expected.content };
        const verdict = await subject.policy.validate(content);
        assert.deepEqual(await subject.policy.validate(content), verdict, "validate is stable");
      }
    },
    "rule 2: merge for an opaque path returns conflict": async () => {
      const subject = await harness.make();
      assert.ok(subject.opaque.length > 0, "the subject supplies an opaque input");
      for (const input of subject.opaque) {
        assert.equal(subject.policy.mergeability(input.path), "opaque", `${input.path} is opaque`);
        const result = await settleMerge(subject.policy, input);
        assert.equal(result.kind, "conflict", `${input.path} is never merged`);
      }
    },
    "rule 3: content that merge returns is accepted by validate": async () => {
      const subject = await harness.make();
      let merged = 0;
      for (const input of subject.mergeable) {
        const result = await settleMerge(subject.policy, input);
        if (result.kind !== "merged") continue;
        merged++;
        const path: VaultPath = input.path;
        const verdict = await subject.policy.validate({ path, content: result.content });
        assert.equal(verdict.kind, "accepted", `merged content of ${path} validates`);
      }
      assert.ok(merged > 0, "at least one sample input merged");
    },
    "rule 4: a failure to merge is a conflict, and an exception counts as one": async () => {
      const subject = await harness.make();
      assert.ok(subject.failing.length > 0, "the subject supplies an input that cannot merge");
      for (const input of subject.failing) {
        const result = await settleMerge(subject.policy, input);
        assert.equal(result.kind, "conflict", `${input.path} ends in conflict`);
        if (result.kind === "conflict") {
          assert.ok(result.reason.length > 0, `${input.path} names a reason`);
        }
      }
    },
  });
}
