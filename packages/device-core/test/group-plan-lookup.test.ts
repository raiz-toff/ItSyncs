/** The plan of a folder move (`group-steps.ts`): the same as asking every member about every other. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, Seq, VaultPath } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import { type MoveMember, planGroup, related, stepFor } from "#src/pull/group-steps.js";

const paths = new ScriptedPathPolicy();
const rel = (a: VaultPath, b: VaultPath): boolean => related(paths, a, b);

/** The plan by the rule itself, with no lookup. */
function plainPlan(members: readonly MoveMember[]) {
  const deferred = new Set(members.filter((m) => m.unacked && rel(m.fromPath, m.toPath)));
  for (;;) {
    for (let grew = true; grew; ) {
      const next = members.find(
        (m) => !deferred.has(m) && [...deferred].some((d) => rel(d.fromPath, m.toPath)),
      );
      grew = next !== undefined;
      if (next !== undefined) deferred.add(next);
    }
    const live = members.filter((m) => !deferred.has(m));
    const temporary = live.filter((m) => rel(m.fromPath, m.toPath));
    const left = live.filter((m) => !temporary.includes(m));
    const ordered: MoveMember[] = [];
    const blockerOf = (m: MoveMember) => left.find((o) => o !== m && rel(o.fromPath, m.toPath));
    let cycle: MoveMember[] | null = null;
    while (left.length > 0 && cycle === null) {
      const free = left.findIndex((m) => blockerOf(m) === undefined);
      if (free >= 0) {
        ordered.push(...left.splice(free, 1));
        continue;
      }
      const walked: MoveMember[] = [];
      let at = left[0] as MoveMember;
      while (!walked.includes(at)) {
        walked.push(at);
        at = blockerOf(at) as MoveMember;
      }
      const found = walked.slice(walked.indexOf(at));
      if (found.some((m) => m.unacked)) {
        cycle = found;
        continue;
      }
      const out = [...found].sort((a, b) => a.index - b.index)[0] as MoveMember;
      temporary.push(out);
      left.splice(left.indexOf(out), 1);
    }
    if (cycle === null) {
      const away = [...temporary].sort((a, b) => a.index - b.index);
      return {
        steps: [
          ...away.map((m) => stepFor(m, true, "pending")),
          ...ordered.map((m) => stepFor(m)),
          ...away.map((m) => stepFor(m, true, "at-temporary")),
        ],
        deferred: members.filter((m) => deferred.has(m)),
      };
    }
    for (const member of cycle) deferred.add(member);
  }
}

test("random groups, with chains, cycles and folders of one another, are planned the same", () => {
  let state = 11;
  const random = (below: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
  const names = ["a", "A", "b", "a/x", "a/y", "A/x", "a/x/z", "b/x", "c", "c/d", "c/D/e", "ab"];
  const aPath = (): VaultPath => names[random(names.length)] as VaultPath;
  let cycles = 0;
  for (let round = 0; round < 4_000; round++) {
    const members = Array.from({ length: 1 + random(8) }, (_, index): MoveMember => {
      const fromPath = random(3) === 0 ? (`${aPath()}${index}` as VaultPath) : aPath();
      return {
        fileId: `F${index}` as MoveMember["fileId"],
        fromPath,
        toPath: random(3) === 0 ? (`${aPath()}${index}` as VaultPath) : aPath(),
        expectedSource: "sha256:0" as ContentHash,
        expectedTarget: "absent",
        unacked: random(4) === 0,
        seq: 7n as Seq,
        index,
      };
    });
    const plan = planGroup(members, paths);
    assert.deepEqual(plan, plainPlan(members));
    if (plan.deferred.length > 0 || plan.steps.some((s) => s.temporaryPath !== null)) cycles += 1;
  }
  assert.ok(cycles > 500, "the groups did wait for one another");
});
