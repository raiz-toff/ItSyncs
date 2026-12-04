/**
 * The setup shared by the two copy-pulled-first scripted runs: A, B and C as copy-already-pulled
 * sets them up, so A's conflict copy G of C2 reaches B by a pull before B's own conflict copy of C2
 * is answered, and the run stops once B has sent that copy, which the network then holds.
 */
import assert from "node:assert/strict";
import type { Request } from "@obsidockd/protocol";
import { BASELINE_PATH } from "#src/baseline.js";
import { World } from "#src/world.js";

const C2 = "content two";
const C3 = "content three";
const F: string = BASELINE_PATH;

function pushedCopy(request: Request): boolean {
  return request.kind === "push" && request.operations.some((op) => op.kind === "conflict-copy");
}

/** Settles until B has sent its conflict copy, which the network then holds. */
export function untilBSendsItsCopy(world: World): void {
  for (let tries = 0; tries < 12; tries++) {
    // Each settle counts messages from its own start, so this waits for B's next push.
    world.settleUntil({ kind: "wire", event: "request-sent", device: "B", message: "push" });
    const sent = world.run.wire.filter((r) => r.event === "request-sent" && r.device === "B");
    const last = sent.at(-1);
    if (last?.event === "request-sent" && pushedCopy(last.request)) return;
  }
  assert.fail("B never pushed a conflict copy");
}

/** A, B and C as copy-already-pulled sets them up: A's copy G reaches B before B's copy does. */
export function copyPulledFirst(): World {
  const world = new World({ baseline: true, devices: ["A", "B", "C"] });
  world.network.fault(
    { channel: "request", from: "A", to: "server", kind: "push" },
    { kind: "delay", byMs: 3_000 },
  );
  world.network.fault(
    { channel: "request", from: "B", to: "server", kind: "push" },
    { kind: "delay", byMs: 9_000 },
  );
  world.deviceA.edit(F, C2);
  world.deviceB.edit(F, C2);
  world.device("C").edit(F, C3);
  untilBSendsItsCopy(world);
  return world;
}
