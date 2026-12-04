import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { type ContentHash, type ContentHasher, sha256ContentHash } from "@obsidockd/protocol";
import {
  createHarness,
  failedKitCases,
  runContentHasherConformance,
} from "@obsidockd/protocol/testing";
import { Sha256ContentHasher } from "#src/testing/index.js";

function run(make: () => ContentHasher) {
  return runContentHasherConformance(
    createHarness<ContentHasher>({ make, reopen: (hasher) => hasher }),
  );
}

test("Sha256ContentHasher passes the kit", async () => {
  const report = await run(() => new Sha256ContentHasher());
  assert.equal(report.cases.length, 5);
});

test("Sha256ContentHasher agrees with node:crypto", () => {
  const hasher = new Sha256ContentHasher();
  const bytes = Uint8Array.from({ length: 1000 }, (_, i) => (i * 31) & 255);
  const expected = createHash("sha256").update(bytes).digest("hex");
  assert.equal(hasher.hash(bytes), `sha256:${expected}`);
});

const FAULTS: readonly { name: string; make: () => ContentHasher; caughtBy: string }[] = [
  {
    name: "hashes the whole backing buffer of a view",
    make: () => ({ hash: (bytes) => sha256ContentHash(new Uint8Array(bytes.buffer)) }),
    caughtBy: "only the bytes of the given view are hashed",
  },
  {
    name: "hashes only the first kilobyte",
    make: () => ({ hash: (bytes) => sha256ContentHash(bytes.subarray(0, 1024)) }),
    caughtBy: "the hash matches fixed SHA-256 vectors",
  },
  {
    name: "remembers the hash by length",
    make: () => {
      const seen = new Map<number, ContentHash>();
      return {
        hash: (bytes) => {
          const known = seen.get(bytes.length) ?? sha256ContentHash(bytes);
          seen.set(bytes.length, known);
          return known;
        },
      };
    },
    caughtBy: "different bytes of the same length give different hashes",
  },
  {
    name: "writes to the bytes while hashing",
    make: () => ({
      hash: (bytes) => {
        const hash = sha256ContentHash(bytes);
        bytes.reverse();
        return hash;
      },
    }),
    caughtBy: "hashing does not change the bytes",
  },
  {
    name: "gives a different hash on each call",
    make: () => {
      const seen = new Set<ContentHash>();
      return {
        hash: (bytes) => {
          const hash = sha256ContentHash(bytes);
          if (seen.has(hash)) return sha256ContentHash(Uint8Array.of(...bytes, 1));
          seen.add(hash);
          return hash;
        },
      };
    },
    caughtBy: "the same bytes give the same hash",
  },
  {
    name: "returns the digest without the sha256 prefix",
    make: () => ({
      hash: (bytes) => sha256ContentHash(bytes).slice("sha256:".length) as ContentHash,
    }),
    caughtBy: "the hash matches fixed SHA-256 vectors",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a hasher that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => run(fault.make));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
