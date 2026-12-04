import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  DeviceIdentityPort,
  HeldItem,
  HeldItemChoices,
  MissingItem,
} from "@obsidockd/protocol";
import {
  createHarness,
  type DeliveredChoice,
  type DeviceIdentitySubject,
  failedKitCases,
  type HeldItemChoicesSubject,
  runDeviceIdentityConformance,
  runHeldItemChoicesConformance,
} from "@obsidockd/protocol/testing";
import { InMemoryDeviceIdentity, RecordingHeldItemChoices } from "#src/testing/index.js";

function choicesHarness(make: () => HeldItemChoicesSubject) {
  return createHarness<HeldItemChoicesSubject>({ make, reopen: (subject) => subject });
}

const recording = (): HeldItemChoicesSubject => {
  const choices = new RecordingHeldItemChoices();
  return { choices, delivered: () => choices.delivered() };
};

test("RecordingHeldItemChoices passes the kit", async () => {
  const report = await runHeldItemChoicesConformance(choicesHarness(recording));
  assert.equal(report.cases.length, 6);
});

/** Builds a faulty implementation from a transform of what the user would receive. */
function faulty(
  transform: (delivered: readonly DeliveredChoice[]) => readonly DeliveredChoice[],
): () => HeldItemChoicesSubject {
  return () => {
    const choices = new RecordingHeldItemChoices();
    return { choices, delivered: () => transform(choices.delivered()) };
  };
}

class Mutating implements HeldItemChoices {
  readonly inner = new RecordingHeldItemChoices();
  requestChoice(item: HeldItem | MissingItem): void {
    (item as { path: string }).path = "changed.md";
    this.inner.requestChoice(item);
  }
  requestBulkChoice(items: readonly HeldItem[]): void {
    this.inner.requestBulkChoice(items);
  }
}

class LiveList implements HeldItemChoices {
  readonly requests: DeliveredChoice[] = [];
  requestChoice(item: HeldItem | MissingItem): void {
    this.requests.push({ kind: "single", item, offered: ["keep"] });
  }
  requestBulkChoice(items: readonly HeldItem[]): void {
    this.requests.push({ kind: "bulk", items, offered: ["keep", "remove-local-copy"] });
  }
}

const CHOICE_FAULTS: readonly {
  name: string;
  make: () => HeldItemChoicesSubject;
  caughtBy: string;
}[] = [
  {
    name: "merges a repeated request into one",
    make: faulty((delivered) =>
      delivered.filter(
        (request, i) => JSON.stringify(request) !== JSON.stringify(delivered[i - 1]),
      ),
    ),
    caughtBy: "each request is delivered exactly once and in order",
  },
  {
    name: "delivers the newest request first",
    make: faulty((delivered) => [...delivered].reverse()),
    caughtBy: "each request is delivered exactly once and in order",
  },
  {
    name: "drops the last item of a bulk request",
    make: faulty((delivered) =>
      delivered.map((request) =>
        request.kind === "bulk" ? { ...request, items: request.items.slice(0, -1) } : request,
      ),
    ),
    caughtBy: "a bulk request covers exactly the items it names",
  },
  {
    name: "stops offering keep for a missing item",
    make: faulty((delivered) =>
      delivered.map((request) =>
        request.kind === "single" && "holdId" in request.item
          ? { ...request, offered: request.offered.filter((choice) => choice !== "keep") }
          : request,
      ),
    ),
    caughtBy: "keep is always offered",
  },
  {
    name: "offers download-again while a hold is unresolved",
    make: faulty((delivered) =>
      delivered.map((request) =>
        request.kind === "single" && "holdId" in request.item
          ? { ...request, offered: ["keep", "download-again"] }
          : request,
      ),
    ),
    caughtBy: "download-again is not offered while the item's hold is unresolved",
  },
  {
    name: "offers remove-local-copy for a missing item",
    make: faulty((delivered) =>
      delivered.map((request) =>
        request.kind === "single" && "holdId" in request.item
          ? { ...request, offered: ["keep", "download-again", "remove-local-copy"] }
          : request,
      ),
    ),
    caughtBy: "each item offers only its own choices",
  },
  {
    name: "writes to the item it was asked about",
    make: () => {
      const choices = new Mutating();
      return { choices, delivered: () => choices.inner.delivered() };
    },
    caughtBy: "asking never changes an item",
  },
  {
    name: "keeps a live reference to the caller's list",
    make: () => {
      const choices = new LiveList();
      return { choices, delivered: () => choices.requests };
    },
    caughtBy: "asking never changes an item",
  },
];

for (const fault of CHOICE_FAULTS) {
  test(`the held-item kit catches an implementation that ${fault.name}`, async () => {
    const failed = await failedKitCases(() =>
      runHeldItemChoicesConformance(choicesHarness(fault.make)),
    );
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}

const SCOPE = { user: "user-1", vault: "vault-1" };

interface IdentitySubject extends DeviceIdentitySubject {
  readonly identity: InMemoryDeviceIdentity;
}

function identitySubject(identity: InMemoryDeviceIdentity): IdentitySubject {
  return {
    identity,
    scope: identity.scope,
    pair: (token) => identity.pair(token),
    forScope: (scope) => identity.forScope(scope),
    wipeVault: () => {},
  };
}

function identityHarness(overrides: {
  make?: () => DeviceIdentitySubject;
  reopen?: (subject: DeviceIdentitySubject) => DeviceIdentitySubject;
}) {
  return createHarness<DeviceIdentitySubject>({
    make: overrides.make ?? (() => identitySubject(new InMemoryDeviceIdentity(SCOPE))),
    reopen:
      overrides.reopen ??
      ((subject) => identitySubject((subject.identity as InMemoryDeviceIdentity).reopen())),
  });
}

test("InMemoryDeviceIdentity passes the kit", async () => {
  const report = await runDeviceIdentityConformance(identityHarness({}));
  assert.equal(report.cases.length, 5);
});

test("each scope of one keychain holds its own token", () => {
  const first = new InMemoryDeviceIdentity(SCOPE);
  const second = first.forScope({ user: "user-1", vault: "vault-2" });
  first.pair("a");
  second.pair("b");
  assert.equal(first.token(), "a");
  assert.equal(second.token(), "b");
});

test("a scope never collides with another scope that joins to the same text", () => {
  const first = new InMemoryDeviceIdentity({ user: "ab", vault: "c" });
  first.pair("a");
  assert.equal(first.forScope({ user: "a", vault: "bc" }).token(), null);
});

const faultyIdentity = (
  token: () => string | null,
  pair: (value: string) => void,
  more: Partial<DeviceIdentitySubject> = {},
): DeviceIdentitySubject => ({
  identity: { token } satisfies DeviceIdentityPort,
  scope: SCOPE,
  pair,
  forScope: () => ({ token }),
  wipeVault: () => {},
  ...more,
});

const IDENTITY_FAULTS: readonly {
  name: string;
  harness: () => ReturnType<typeof identityHarness>;
  caughtBy: string;
}[] = [
  {
    name: "shares one token across every vault and user",
    harness: () =>
      identityHarness({
        make: () => {
          let stored: string | null = null;
          return faultyIdentity(
            () => stored,
            (value) => {
              stored = value;
            },
          );
        },
        reopen: (subject) => subject,
      }),
    caughtBy: "a token is scoped to one user and one vault",
  },
  {
    name: "keeps the token only in memory",
    harness: () =>
      identityHarness({
        reopen: () => identitySubject(new InMemoryDeviceIdentity(SCOPE)),
      }),
    caughtBy: "the token survives a restart",
  },
  {
    name: "keeps the token inside the vault",
    harness: () =>
      identityHarness({
        make: () => {
          let stored: string | null = null;
          return faultyIdentity(
            () => stored,
            (value) => {
              stored = value;
            },
            {
              forScope: () => ({ token: () => null }),
              wipeVault: () => {
                stored = null;
              },
            },
          );
        },
        reopen: (subject) => subject,
      }),
    caughtBy: "the token is stored outside the vault",
  },
  {
    name: "keeps the first token when pairing again",
    harness: () =>
      identityHarness({
        make: () => {
          let stored: string | null = null;
          return faultyIdentity(
            () => stored,
            (value) => {
              stored ??= value;
            },
            { forScope: () => ({ token: () => null }) },
          );
        },
        reopen: (subject) => subject,
      }),
    caughtBy: "the stored token is returned unchanged",
  },
];

for (const fault of IDENTITY_FAULTS) {
  test(`the identity kit catches an implementation that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => runDeviceIdentityConformance(fault.harness()));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
