/** Only a result and idle work change the lane's place (`lane-guard.ts`; FR-049, M3). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { guardLane, keepsLane, LANE_BROKEN } from "#src/lane-guard.js";
import { C2, entry, page, pos, Rig, serveContents } from "./harness.js";

/** A device writing the file of a pulled edit: its vault apply is open. */
function applying(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  const answer = page(rig.counter(), [entry({ seq: 101, content: C2 })], { head: pos(101) });
  rig.input({ kind: "response", response: answer }, (e) => e.kind === "vault-apply");
  assert.ok(rig.state.job !== null && rig.state.page !== null && rig.state.inFlight !== null);
  return rig;
}

test("M3: an input that ends or replaces the job, the page or the folder breaks the lane", () => {
  const { state } = applying();
  assert.equal(keepsLane(state, { ...state, job: null }), false);
  assert.equal(
    keepsLane(state, { ...state, job: { kind: "effects", follow: { kind: "none" } } }),
    false,
  );
  assert.equal(keepsLane(state, { ...state, page: null }), false);
});

test("near miss: noting work, a result, and a state left alone keep it", () => {
  const { state } = applying();
  assert.equal(keepsLane(state, state), true);
  assert.equal(
    keepsLane(state, { ...state, work: { ...state.work, pullDue: true }, awaiting: null }),
    true,
  );
  assert.equal(keepsLane(state, { ...state, inFlight: null, job: null, page: null }), true);
});

test("FR-049: a broken lane stops the device with a report and the cursor never passes the entry", () => {
  const rig = applying();
  rig.state = guardLane(rig.state, { ...rig.state, job: null });
  rig.run();
  assert.equal(rig.state.phase.kind, "stopped");
  assert.equal(rig.state.lastError, LANE_BROKEN);
  assert.deepEqual(rig.notices, ["stop-report"]);
  assert.equal(rig.snapshot().state.cursor?.seq, 100n);
  // A restart applies the entry from what was durable.
  rig.crash();
  rig.boot();
  const answer = page(rig.counter(), [entry({ seq: 101, content: C2 })], { head: pos(101) });
  rig.input({ kind: "response", response: answer });
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
});
