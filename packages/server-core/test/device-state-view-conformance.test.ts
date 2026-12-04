import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type Seq,
  toSafeCount,
  toSeq,
  toServerTimeMs,
  utf8Encode,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import { createHarness, failedKitCases, type KitReport } from "@obsidockd/protocol/testing";
import { createDeviceStateView, deviceStateOf } from "#src/device-state.js";
import { genesis } from "#src/journal/chain.js";
import { genesisPosition } from "#src/journal/positions.js";
import type { DeviceRecord, DeviceState, DeviceStateView } from "#src/ports/index.js";
import { type DeviceStateViewSubject, runDeviceStateViewConformance } from "#src/testing/index.js";
import { Harness } from "./support/harness.js";
import { landEdit } from "./support/journal.js";
import { done, webChange } from "./support/lane.js";
import { E1, VAULT } from "./support/requests.js";

const OTHER: VaultId = "vault-2";

function headOf(h: Harness, vault: VaultId): Seq {
  return h.store.loadBoot().vaults.find((v) => v.vaultId === vault)?.head ?? toSeq(0n);
}

function open(h: Harness, vault: VaultId, epochs: boolean): void {
  const result = h.store.commit({
    vault,
    expect: { head: toSeq(0n), files: [] },
    vaultUpdate: {
      nextSeq: toSeq(1n),
      head: toSeq(0n),
      headCheck: genesis(vault),
      entryCount: toSafeCount(0),
    },
    position: genesisPosition(vault),
    ...(epochs
      ? {
          epochs: [
            {
              epoch: E1,
              status: "current" as const,
              origin: "issued" as const,
              cause: "first-start" as const,
              createdAt: toServerTimeMs(1),
            },
          ],
        }
      : {}),
  });
  assert.equal(typeof result, "object");
}

/** The real server over `InMemoryServerStore`, with both vaults open and no device paired. */
function subjectWith(wrap: (view: DeviceStateView, h: Harness) => DeviceStateView = (v) => v) {
  return (): DeviceStateViewSubject => {
    const h = new Harness({ bare: true });
    open(h, VAULT, true);
    open(h, OTHER, false);
    h.start();
    let file: FileId | null = null;
    let edits = 0;
    return {
      view: wrap(createDeviceStateView(h.store), h),
      vault: VAULT,
      otherVault: OTHER,
      putDevice(record: DeviceRecord) {
        const result = h.store.commit({
          vault: record.vaultId,
          expect: { head: headOf(h, record.vaultId), files: [] },
          device: record,
        });
        assert.equal(typeof result, "object");
      },
      appendEntries(count: number) {
        const seqs: Seq[] = [];
        for (let i = 0; i < count; i++) {
          if (file === null) {
            const created = done(
              webChange(h, {
                action: "create",
                path: "kit.md" as VaultPath,
                base: null,
                content: utf8Encode("kit"),
              }),
            );
            file = created.result.file as FileId;
          } else {
            landEdit(h, file, utf8Encode(`kit edit ${++edits}`));
          }
          seqs.push(headOf(h, VAULT));
        }
        return seqs;
      },
      compact: () => h.store.compact(VAULT),
    };
  };
}

function run(make = subjectWith()): Promise<KitReport> {
  return runDeviceStateViewConformance(
    createHarness<DeviceStateViewSubject>({ make, reopen: (subject) => subject }),
  );
}

test("the production view over InMemoryServerStore passes the kit", async () => {
  const report = await run();
  assert.equal(report.cases.length, 9);
});

/** A view that lists through `deviceStateOf`, with one rule broken. */
function viewOf(
  h: Harness,
  map: (state: DeviceState, record: DeviceRecord) => DeviceState | DeviceState[] | null,
  vaults: (vault: VaultId) => readonly VaultId[] = (vault) => [vault],
): DeviceStateView {
  return {
    devices: (vault) =>
      vaults(vault).flatMap((v) =>
        h.store.readDeviceStates(v).flatMap((fact) => {
          const out = map(deviceStateOf(fact), fact.device);
          return out === null ? [] : Array.isArray(out) ? out : [out];
        }),
      ),
  };
}

const FAULTS: readonly {
  readonly name: string;
  readonly wrap: (view: DeviceStateView, h: Harness) => DeviceStateView;
  readonly caughtBy: string;
}[] = [
  {
    name: "subtracts sequences for lag",
    wrap: (_view, h) =>
      viewOf(h, (state) => ({
        ...state,
        lag:
          state.cursor === null ? null : toSafeCount(Number(headOf(h, state.vault) - state.cursor)),
      })),
    caughtBy: "lag counts entries, never a subtraction of sequences",
  },
  {
    name: "lists another vault's devices",
    wrap: (_view, h) =>
      viewOf(
        h,
        (state) => state,
        (vault) => (vault === VAULT ? [VAULT, OTHER] : [vault]),
      ),
    caughtBy: "exactly one entry per device of the vault, and none of another vault",
  },
  {
    name: "lists a device twice",
    wrap: (_view, h) => viewOf(h, (state) => [state, state]),
    caughtBy: "exactly one entry per device of the vault, and none of another vault",
  },
  {
    name: "leaves out a device that has not reported",
    wrap: (_view, h) => viewOf(h, (state) => (state.report === null ? null : state)),
    caughtBy: "exactly one entry per device of the vault, and none of another vault",
  },
  {
    name: "keeps the first report it saw",
    wrap: (_view, h) => {
      const first = new Map<string, DeviceState["report"]>();
      return viewOf(h, (state) => {
        if (!first.has(state.device)) first.set(state.device, state.report);
        return { ...state, report: first.get(state.device) ?? null };
      });
    },
    caughtBy: "the last accepted report is shown whole",
  },
  {
    name: "shows its own clock as the contact time",
    wrap: (_view, h) => viewOf(h, (state) => ({ ...state, lastContactAt: toServerTimeMs(42) })),
    caughtBy: "the contact time and the last rejection are the ones the server recorded",
  },
  {
    name: "reports a lag for a device with no cursor",
    wrap: (_view, h) =>
      viewOf(h, (state, record) => ({
        ...state,
        lag: state.lag ?? toSafeCount(h.store.readDeviceStates(record.vaultId).length),
      })),
    caughtBy: "a device that declared no cursor has neither cursor nor lag",
  },
  {
    name: "drops the flags",
    wrap: (_view, h) => viewOf(h, (state) => ({ ...state, flags: [] })),
    caughtBy: "the flags are shown as recorded",
  },
  {
    name: "hands out the entries it keeps",
    wrap: (view) => {
      let kept: DeviceState[] | null = null;
      return {
        async devices(vault) {
          kept ??= await view.devices(vault);
          return kept;
        },
      };
    },
    caughtBy: "an entry the caller changes does not change the next listing",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a view that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => run(subjectWith(fault.wrap)));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
