import {
  type FileId,
  fileIdFromBytes,
  type MaybePromise,
  type OperationId,
  operationIdFromBytes,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  type ConformanceHarness,
  cloneData,
  type KitReport,
  runKit,
  throwsOrRejects,
} from "@obsidockd/protocol/testing";
import type { AlertSink, OwnerAlert } from "../../ports/index.js";

export interface AlertSinkSubject {
  readonly sink: AlertSink;
  /** Every alert received so far, in order. */
  received(): readonly OwnerAlert[];
  /** Makes whatever shows the alerts fail from now on. */
  breakDisplay(): MaybePromise<void>;
}

const VAULT: VaultId = "vault-one";
const DEVICE = "device-one";
const PATH = "notes/a.md" as VaultPath;
const FILE: FileId = fileIdFromBytes(new Uint8Array(16).fill(1));
const OPERATION: OperationId = operationIdFromBytes(new Uint8Array(16).fill(2));

/** One alert of every member. The type fails to compile when a member is left out. */
const ONE_OF_EACH = {
  quota: { kind: "quota", vault: VAULT },
  "plain-file-failure": {
    kind: "plain-file-failure",
    vault: VAULT,
    path: PATH,
    cause: "disk-changed",
  },
  "restore-suspected": { kind: "restore-suspected", vault: null },
  "unverified-value": { kind: "unverified-value", vault: VAULT, device: DEVICE },
  "superseded-lineage": { kind: "superseded-lineage", vault: VAULT, device: DEVICE },
  "lineage-replaced": { kind: "lineage-replaced", vault: VAULT, device: DEVICE },
  "sequence-exhausted": { kind: "sequence-exhausted", vault: VAULT },
  "wrong-volume": { kind: "wrong-volume" },
  "journal-unusable": { kind: "journal-unusable" },
  "commit-recheck-exhausted": {
    kind: "commit-recheck-exhausted",
    vault: VAULT,
    operationId: OPERATION,
  },
  "disk-changes-held": {
    kind: "disk-changes-held",
    vault: VAULT,
    batchId: "batch-one",
    edited: 2,
    created: 1,
  },
  "conflict-copy-paths-exhausted": {
    kind: "conflict-copy-paths-exhausted",
    vault: VAULT,
    file: FILE,
    path: PATH,
  },
} as const satisfies { readonly [Kind in OwnerAlert["kind"]]: Extract<OwnerAlert, { kind: Kind }> };

/** Every member of `OwnerAlert`, once each. */
export const EVERY_OWNER_ALERT: readonly OwnerAlert[] = Object.values(ONE_OF_EACH);

/** The rules of table-h-interfaces section 12 for `AlertSink`. */
export function runAlertSinkConformance(
  harness: ConformanceHarness<AlertSinkSubject>,
): Promise<KitReport> {
  const { assert } = harness;

  return runKit(harness, "AlertSink", {
    "every member of OwnerAlert arrives once and in order": async () => {
      const subject = await harness.make();
      for (const alert of EVERY_OWNER_ALERT) subject.sink.alert(alert);
      assert.equal(EVERY_OWNER_ALERT.length, 12, "the contract names twelve alerts");
      assert.deepEqual(subject.received(), EVERY_OWNER_ALERT, "each alert, as it was sent");
    },
    "a repeated alert is not merged away": async () => {
      const subject = await harness.make();
      const quota = ONE_OF_EACH.quota;
      subject.sink.alert(quota);
      subject.sink.alert(quota);
      subject.sink.alert(ONE_OF_EACH["wrong-volume"]);
      subject.sink.alert(quota);
      assert.deepEqual(
        subject.received(),
        [quota, quota, ONE_OF_EACH["wrong-volume"], quota],
        "all four calls are kept",
      );
    },
    "a long run of alerts is kept whole": async () => {
      const subject = await harness.make();
      const alerts = Array.from(
        { length: 2000 },
        (_, index): OwnerAlert => ({
          kind: "disk-changes-held",
          vault: VAULT,
          batchId: `batch-${index}`,
          edited: index,
          created: 0,
        }),
      );
      for (const alert of alerts) subject.sink.alert(alert);
      assert.deepEqual(subject.received(), alerts, "no alert is dropped");
    },
    "the record does not change when the caller reuses its alert": async () => {
      const subject = await harness.make();
      const alert = cloneData(ONE_OF_EACH["disk-changes-held"]) as {
        -readonly [K in keyof (typeof ONE_OF_EACH)["disk-changes-held"]]: unknown;
      };
      subject.sink.alert(alert as OwnerAlert);
      alert.edited = 99;
      assert.deepEqual(
        subject.received(),
        [ONE_OF_EACH["disk-changes-held"]],
        "the sink keeps what it was sent",
      );
    },
    "the sink never throws into the core": async () => {
      const subject = await harness.make();
      await subject.breakDisplay();
      const threw = await throwsOrRejects(() => {
        for (const alert of EVERY_OWNER_ALERT) subject.sink.alert(alert);
      });
      assert.equal(threw, false, "a failing display stays inside the sink");
      assert.equal(subject.received().length, EVERY_OWNER_ALERT.length, "every alert counts");
    },
  });
}
