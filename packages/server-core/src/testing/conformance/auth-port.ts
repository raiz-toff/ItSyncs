import {
  type DeviceId,
  type EpochId,
  epochIdFromBytes,
  type LineageId,
  lineageIdFromBytes,
  type MaybePromise,
  type VaultId,
} from "@obsidockd/protocol";
import { type ConformanceHarness, type KitReport, runKit } from "@obsidockd/protocol/testing";
import type { AuthPort } from "../../ports/index.js";

export interface AuthPortSubject {
  readonly auth: AuthPort;
  /** A valid token for this device in this vault. */
  tokenFor(device: DeviceId, vault: VaultId): MaybePromise<string>;
  /** The token now counts as issued under this epoch. */
  issueUnder(device: DeviceId, epoch: EpochId): MaybePromise<void>;
  revoke(token: string): MaybePromise<void>;
  /** The lineages durably bound to the device, oldest first. */
  boundLineages(device: DeviceId): MaybePromise<readonly LineageId[]>;
  /** Every device an authentication recorded anything for, in order. */
  recordedDevices(): MaybePromise<readonly DeviceId[]>;
}

const VAULT: VaultId = "vault-one";
const OTHER_VAULT: VaultId = "vault-two";
const DEVICE: DeviceId = "device-one";
const OTHER_DEVICE: DeviceId = "device-two";
const EARLIER_EPOCH: EpochId = epochIdFromBytes(new Uint8Array(16).fill(9));
const LINEAGE: LineageId = lineageIdFromBytes(new Uint8Array(16).fill(1));
const NEXT_LINEAGE: LineageId = lineageIdFromBytes(new Uint8Array(16).fill(2));

/** The rules of table-h-interfaces section 9. */
export function runAuthPortConformance(
  harness: ConformanceHarness<AuthPortSubject>,
): Promise<KitReport> {
  const { assert } = harness;

  return runKit(harness, "AuthPort", {
    "a valid token identifies its device and the epoch it was issued under": async () => {
      const subject = await harness.make();
      await subject.issueUnder(DEVICE, EARLIER_EPOCH);
      const token = await subject.tokenFor(DEVICE, VAULT);
      assert.deepEqual(
        await subject.auth.authenticate(token, VAULT),
        { kind: "valid", device: DEVICE, issuedUnderEpoch: EARLIER_EPOCH },
        "the device and its epoch",
      );
    },
    "a token is scoped to one vault": async () => {
      const subject = await harness.make();
      const token = await subject.tokenFor(DEVICE, VAULT);
      assert.deepEqual(
        await subject.auth.authenticate(token, OTHER_VAULT),
        { kind: "invalid" },
        "another vault refuses the token",
      );
    },
    "a token for one device does not identify another": async () => {
      const subject = await harness.make();
      const token = await subject.tokenFor(DEVICE, VAULT);
      const result = await subject.auth.authenticate(token, VAULT);
      assert.ok(result.kind === "valid" && result.device === DEVICE, "it names its own device");
      assert.notEqual(
        await subject.tokenFor(OTHER_DEVICE, VAULT),
        token,
        "each device has its own token",
      );
    },
    "an invalid token records nothing for any device": async () => {
      const subject = await harness.make();
      const token = await subject.tokenFor(DEVICE, VAULT);
      for (const presented of ["", "not-a-token", `${token}-forged`]) {
        assert.deepEqual(
          await subject.auth.authenticate(presented, VAULT),
          { kind: "invalid" },
          `${JSON.stringify(presented)} is refused`,
        );
      }
      await subject.auth.authenticate(token, OTHER_VAULT);
      assert.deepEqual(await subject.recordedDevices(), [], "nothing was recorded");
    },
    "a revoked token is refused at once": async () => {
      const subject = await harness.make();
      const token = await subject.tokenFor(DEVICE, VAULT);
      await subject.revoke(token);
      assert.deepEqual(await subject.auth.authenticate(token, VAULT), { kind: "invalid" }, "now");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(
        await reopened.auth.authenticate(token, VAULT),
        { kind: "invalid" },
        "and after a crash",
      );
    },
    "bindLineage is durable when it resolves": async () => {
      const subject = await harness.make();
      await subject.auth.bindLineage(DEVICE, LINEAGE);
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await reopened.boundLineages(DEVICE), [LINEAGE], "the binding survives");
    },
    "repeating bindLineage is harmless": async () => {
      const subject = await harness.make();
      await subject.auth.bindLineage(DEVICE, LINEAGE);
      await subject.auth.bindLineage(DEVICE, LINEAGE);
      await subject.auth.bindLineage(DEVICE, NEXT_LINEAGE);
      await subject.auth.bindLineage(DEVICE, NEXT_LINEAGE);
      assert.deepEqual(
        await subject.boundLineages(DEVICE),
        [LINEAGE, NEXT_LINEAGE],
        "each lineage is bound once, in order",
      );
    },
  });
}
