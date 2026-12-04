/** Status evaluation (T196: FR-107, FR-119). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceStoreSnapshot } from "@obsidockd/protocol";
import type { DeviceState } from "#src/state.js";
import { deviceStatus, lastPullAtHead } from "#src/status.js";
import { A_MD, C2, E1, E2, F1, hashOf, page, pos, Rig, text } from "./harness.js";

/** The state with its mirror's sync state changed, as a test fixture. */
function withSync(state: DeviceState, change: Partial<DeviceStoreSnapshot["state"]>): DeviceState {
  const store = state.store as DeviceStoreSnapshot;
  return { ...state, store: { ...store, state: { ...store.state, ...change } } };
}

function withStore(state: DeviceState, change: Partial<DeviceStoreSnapshot>): DeviceState {
  return { ...state, store: { ...(state.store as DeviceStoreSnapshot), ...change } };
}

test("FR-107: a device is synced once its latest pull showed the cursor at the head in the current epoch", () => {
  const rig = Rig.synced().ready();
  assert.deepEqual(rig.snapshot().state.lastPull, { atHead: true, epoch: E1 });
  assert.equal(lastPullAtHead(rig.state), true);
  const status = deviceStatus(rig.state);
  assert.equal(status.state, "synced");
  assert.equal(status.detail.queueLength, 0);
  assert.equal(status.detail.nextStep, null);
});

test("FR-107: before any pull, and after a pull that stopped short of the head, the device is not synced", () => {
  const rig = Rig.synced();
  rig.boot();
  assert.equal(rig.snapshot().state.lastPull, null);
  assert.notEqual(deviceStatus(rig.state).state, "synced", "a pull is outstanding");
  assert.equal(deviceStatus(withSync(rig.state, { lastPull: null })).state, "syncing");
  // A page whose end is short of the head shows the cursor behind it.
  rig.input({ kind: "response", response: page(rig.counter(), [], { head: pos(105) }) });
  assert.deepEqual(rig.snapshot().state.lastPull, { atHead: false, epoch: E1 });
  assert.equal(lastPullAtHead(rig.state), false);
  assert.notEqual(deviceStatus(rig.state).state, "synced");
});

test("FR-107: a pull at the head under another epoch than the current one is not synced", () => {
  const rig = Rig.synced().ready();
  const other = withSync(rig.state, { lastPull: { atHead: true, epoch: E2 } });
  assert.equal(lastPullAtHead(other), false);
  const status = deviceStatus(other);
  assert.equal(status.state, "error");
  assert.equal(status.detail.nextStep, "check-server");
});

test("FR-107: a queued change is not synced: syncing while it is pushed", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.lastSent().kind, "push");
  assert.equal(rig.queue().length, 1);
  const status = deviceStatus(rig.state);
  assert.equal(status.state, "syncing");
  assert.equal(status.detail.queueLength, 1);
});

test("FR-107: a blocked item is not synced, and says to resolve it", () => {
  const rig = Rig.synced().ready();
  const blocked = withStore(rig.state, {
    blocked: [
      {
        path: A_MD,
        reason: "path-rejected",
        fileId: F1,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  const status = deviceStatus(blocked);
  assert.equal(status.state, "error");
  assert.equal(status.detail.blockedCount, 1);
  assert.equal(status.detail.nextStep, "resolve-blocked-items");
});

test("FR-107: a held item is not synced, and says to review it", () => {
  const rig = Rig.synced().ready();
  const held = withStore(rig.state, {
    held: [{ path: A_MD, contentHash: hashOf(C2), fileId: null, epoch: E1 }],
  });
  const status = deviceStatus(held);
  assert.equal(status.state, "error");
  assert.equal(status.detail.heldCount, 1);
  assert.equal(status.detail.nextStep, "review-held-items");
});

test("FR-107, FR-119: a missing item is reported and keeps the device from synced until it clears", () => {
  const rig = Rig.synced();
  rig.vault.evict(A_MD);
  rig.ready();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  const status = deviceStatus(rig.state);
  assert.equal(status.state, "error");
  assert.equal(status.detail.missingCount, 1);
  assert.equal(status.detail.nextStep, "review-missing-items");
  const cleared = withStore(rig.state, { missing: [] });
  assert.equal(deviceStatus(cleared).state, "synced", "once the item clears, the device is synced");
});

test("FR-107: synced needs every condition at once; each one alone keeps it from synced", () => {
  const rig = Rig.synced().ready();
  assert.equal(deviceStatus(rig.state).state, "synced");
  const failing: DeviceState[] = [
    withSync(rig.state, { lastPull: null }),
    withSync(rig.state, { lastPull: { atHead: false, epoch: E1 } }),
    withSync(rig.state, { lastPull: { atHead: true, epoch: E2 } }),
    withStore(rig.state, { missing: [{ fileId: F1, path: A_MD, holdId: null }] }),
    withStore(rig.state, {
      held: [{ path: A_MD, contentHash: hashOf(C2), fileId: null, epoch: E1 }],
    }),
  ];
  for (const state of failing) assert.notEqual(deviceStatus(state).state, "synced");
});
