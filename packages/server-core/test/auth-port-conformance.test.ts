import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceId, EpochId, LineageId, VaultId } from "@obsidockd/protocol";
import { createHarness, failedKitCases, type KitReport } from "@obsidockd/protocol/testing";
import {
  AcceptAllAuth,
  type AuthDisk,
  type AuthPortSubject,
  runAuthPortConformance,
} from "#src/testing/index.js";

const DEFAULT_EPOCH = "6d5f7a30-0d3a-4c5b-8e7f-1a2b3c4d5e6f" as EpochId;

interface DoubleSubject extends AuthPortSubject {
  readonly double: AcceptAllAuth;
}

function subjectOver(
  double: AcceptAllAuth,
  overrides: Partial<AuthPortSubject> = {},
): DoubleSubject {
  return {
    double,
    auth: double,
    tokenFor: (device, vault) => double.tokenFor(device, vault),
    issueUnder: (device, epoch) => double.issueUnder(device, epoch),
    revoke: (token) => double.revoke(token),
    boundLineages: (device) => double.boundLineages(device),
    recordedDevices: () => double.contacts(),
    ...overrides,
  };
}

function run(
  make: () => DoubleSubject = () => subjectOver(new AcceptAllAuth(DEFAULT_EPOCH)),
  reopen: (subject: DoubleSubject) => DoubleSubject = (subject) =>
    subjectOver(subject.double.crash()),
): Promise<KitReport> {
  return runAuthPortConformance(
    createHarness<AuthPortSubject>({
      make,
      reopen: (subject) => reopen(subject as DoubleSubject),
    }),
  );
}

test("AcceptAllAuth passes the kit", async () => {
  const report = await run();
  assert.equal(report.cases.length, 7);
});

test("the epoch a token was issued under survives a crash", () => {
  const auth = new AcceptAllAuth(DEFAULT_EPOCH);
  const token = auth.tokenFor("device", "vault");
  const earlier = "11111111-0d3a-4c5b-8e7f-1a2b3c4d5e6f" as EpochId;
  auth.issueUnder("device", earlier);
  assert.deepEqual(auth.crash().authenticate(token, "vault"), {
    kind: "valid",
    device: "device",
    issuedUnderEpoch: earlier,
  });
});

test("a token with no script counts as issued under the default epoch", () => {
  const auth = new AcceptAllAuth(DEFAULT_EPOCH);
  assert.deepEqual(auth.authenticate(auth.tokenFor("device", "vault"), "vault"), {
    kind: "valid",
    device: "device",
    issuedUnderEpoch: DEFAULT_EPOCH,
  });
  assert.deepEqual(auth.contacts(), ["device"]);
});

/** Ignores which vault the token was issued for. */
class AnyVault extends AcceptAllAuth {
  override authenticate(token: string, _vault: VaultId) {
    const vault = token.split("\u0000")[1] ?? "";
    return super.authenticate(token, vault);
  }
}

/** Records contact for whichever device the token seems to name, valid or not. */
class RecordsInvalidTokens extends AcceptAllAuth {
  readonly #seen: DeviceId[] = [];
  override authenticate(token: string, vault: VaultId) {
    const result = super.authenticate(token, vault);
    if (result.kind === "invalid") this.#seen.push("device-one");
    return result;
  }
  override contacts() {
    return [...this.#seen, ...super.contacts()];
  }
}

/** Accepts anything at all. */
class AcceptsAnything extends AcceptAllAuth {
  override authenticate(_token: string, _vault: VaultId) {
    return { kind: "valid", device: "device-one", issuedUnderEpoch: DEFAULT_EPOCH } as const;
  }
}

/** Keeps a revocation in memory. */
class ForgetsRevocations extends AcceptAllAuth {
  readonly #revoked = new Set<string>();
  readonly #shared: AuthDisk;
  constructor(
    epoch: EpochId,
    disk: AuthDisk = {
      issued: new Map(),
      issuedUnder: new Map(),
      lineages: new Map(),
      revoked: new Set(),
    },
  ) {
    super(epoch, disk);
    this.#shared = disk;
  }
  override revoke(token: string): void {
    this.#revoked.add(token);
  }
  override authenticate(token: string, vault: VaultId) {
    if (this.#revoked.has(token)) return { kind: "invalid" } as const;
    return super.authenticate(token, vault);
  }
  override crash(): AcceptAllAuth {
    return new ForgetsRevocations(DEFAULT_EPOCH, this.#shared);
  }
}

/** Keeps bindings in memory. */
class VolatileBindings extends AcceptAllAuth {
  readonly #bound: LineageId[] = [];
  override bindLineage(_device: DeviceId, lineage: LineageId): void {
    this.#bound.push(lineage);
  }
  override boundLineages() {
    return [...this.#bound];
  }
  override crash(): AcceptAllAuth {
    return new VolatileBindings(DEFAULT_EPOCH);
  }
}

/** Binds a lineage again each time it is asked. */
class DuplicatesBindings extends AcceptAllAuth {
  readonly #bound: LineageId[] = [];
  override bindLineage(device: DeviceId, lineage: LineageId): void {
    this.#bound.push(lineage);
    super.bindLineage(device, lineage);
  }
  override boundLineages() {
    return [...this.#bound];
  }
}

const over = (make: () => AcceptAllAuth) => () => run(() => subjectOver(make()));

const FAULTS: readonly {
  readonly name: string;
  readonly report: () => Promise<KitReport>;
  readonly caughtBy: string;
}[] = [
  {
    name: "accepts a token in any vault",
    report: over(() => new AnyVault(DEFAULT_EPOCH)),
    caughtBy: "a token is scoped to one vault",
  },
  {
    name: "records something for an invalid token",
    report: over(() => new RecordsInvalidTokens(DEFAULT_EPOCH)),
    caughtBy: "an invalid token records nothing for any device",
  },
  {
    name: "accepts any string as a token",
    report: over(() => new AcceptsAnything(DEFAULT_EPOCH)),
    caughtBy: "an invalid token records nothing for any device",
  },
  {
    name: "forgets a revocation in a crash",
    report: over(() => new ForgetsRevocations(DEFAULT_EPOCH)),
    caughtBy: "a revoked token is refused at once",
  },
  {
    name: "loses a lineage binding in a crash",
    report: over(() => new VolatileBindings(DEFAULT_EPOCH)),
    caughtBy: "bindLineage is durable when it resolves",
  },
  {
    name: "binds the same lineage twice",
    report: over(() => new DuplicatesBindings(DEFAULT_EPOCH)),
    caughtBy: "repeating bindLineage is harmless",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches auth that ${fault.name}`, async () => {
    const failed = await failedKitCases(fault.report);
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
