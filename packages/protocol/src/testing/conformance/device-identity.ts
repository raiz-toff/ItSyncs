import type { DeviceIdentityPort, MaybePromise } from "../../ports/index.js";
import { type ConformanceHarness, type KitReport, runKit } from "./harness.js";

export interface DeviceIdentitySubject {
  readonly identity: DeviceIdentityPort;
  /** Stores a token for this subject's user and vault. */
  pair(token: string): MaybePromise<void>;
  /** The same device's identity for another user or vault. */
  forScope(scope: { readonly user: string; readonly vault: string }): DeviceIdentityPort;
  /** Destroys every file inside the vault folder. */
  wipeVault(): MaybePromise<void>;
  readonly scope: { readonly user: string; readonly vault: string };
}

/** Rules of table-h-interfaces section 9 and FR-064. */
export function runDeviceIdentityConformance(
  harness: ConformanceHarness<DeviceIdentitySubject>,
): Promise<KitReport> {
  const { assert } = harness;
  return runKit(harness, "DeviceIdentityPort", {
    "an unpaired device has no token": async () => {
      const subject = await harness.make();
      assert.equal(await subject.identity.token(), null, "no token before pairing");
    },
    "the stored token is returned unchanged": async () => {
      const subject = await harness.make();
      await subject.pair("token-1");
      assert.equal(await subject.identity.token(), "token-1", "the first read");
      assert.equal(await subject.identity.token(), "token-1", "a repeated read");
      await subject.pair("token-2");
      assert.equal(await subject.identity.token(), "token-2", "pairing again replaces it");
    },
    "the token survives a restart": async () => {
      const subject = await harness.make();
      await subject.pair("token-1");
      const reopened = await harness.crashAndReopen(subject);
      assert.equal(await reopened.identity.token(), "token-1", "the token is durable");
    },
    "a token is scoped to one user and one vault": async () => {
      const subject = await harness.make();
      await subject.pair("token-1");
      const { user, vault } = subject.scope;
      const otherVault = subject.forScope({ user, vault: `${vault}-other` });
      const otherUser = subject.forScope({ user: `${user}-other`, vault });
      assert.equal(await otherVault.token(), null, "another vault sees no token");
      assert.equal(await otherUser.token(), null, "another user sees no token");
    },
    "the token is stored outside the vault": async () => {
      const subject = await harness.make();
      await subject.pair("token-1");
      await subject.wipeVault();
      assert.equal(await subject.identity.token(), "token-1", "wiping the vault keeps the token");
    },
  });
}
