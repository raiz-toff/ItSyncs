import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  authTagFromBytes,
  type EpochId,
  fileIdFromBytes,
  historyCheckFromBytes,
  type JournalEntry,
  operationIdFromBytes,
  presentEntryV1,
  type Request,
  revisionIdFromBytes,
  type Seq,
  sha256ContentHash,
  toSafeCount,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { ScriptedRun, type ScriptedStep } from "#src/run.js";
import {
  canRepresentV0,
  decodeRequestV0,
  decodeResponseV0,
  encodeRequestV0,
  presentEntryV0,
  VERSION_ZERO,
  VERSION_ZERO_CODEC,
  VERSION_ZERO_WIRE,
  versionZeroRegistry,
} from "#src/testing/version-zero.js";

const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
const OP = operationIdFromBytes(new Uint8Array(16).fill(1));
const HASH = sha256ContentHash(utf8Encode("abc"));
const F1 = fileIdFromBytes(new Uint8Array(16).fill(2));
const R1 = revisionIdFromBytes(new Uint8Array(16).fill(3));

function entry(path: string, state: "live" | "deleted" = "live"): JournalEntry {
  return {
    epoch: EPOCH,
    seq: 12n as Seq,
    kind: state === "live" ? "create" : "delete",
    file: null,
    revisions: [
      {
        revisionId: R1,
        file: F1,
        parents: [],
        contentHash: HASH,
        size: toSafeCount(3) as never,
        path: path as VaultPath,
        state,
        changes: ["content"],
        origin: "device",
        role: "current",
      },
    ],
    members: [],
    operationId: OP,
    autoMerged: false,
    holdId: null,
    envelope: null,
  };
}

function pushRequest(version: number): Request {
  return {
    version,
    kind: "push",
    vault: "vault-1",
    epoch: null,
    nonce: { lineage: null, counter: 3n },
    cursor: null,
    seen: null,
    report: {
      queueLength: 0,
      blockedCount: 0,
      heldCount: 0,
      missingCount: 0,
      lastErrorCode: null,
      protocolVersion: version,
      softwareVersion: "t",
    },
    operations: [
      {
        operationId: OP,
        envelope: null,
        kind: "create",
        path: "notes/a.md" as VaultPath,
        content: { hash: HASH, size: 3 },
      },
    ],
  } as unknown as Request;
}

test("version 0 is the previous version: a registry holds it beside version 1", () => {
  assert.equal(VERSION_ZERO, 0);
  assert.equal(VERSION_ZERO_CODEC.version, 0);
  assert.equal(VERSION_ZERO_WIRE.version, 0);
  assert.deepEqual(versionZeroRegistry().supportedVersions(), [0, 1]);
});

test("a version 0 request carries no envelope, and decodes with an empty one at version 0", () => {
  const wire = encodeRequestV0(pushRequest(0)) as { operations: Record<string, unknown>[] };
  assert.ok(!("envelope" in (wire.operations[0] as object)));
  const decoded = decodeRequestV0(JSON.parse(JSON.stringify(wire)));
  assert.equal(decoded.kind, "request");
  if (decoded.kind !== "request") return;
  assert.equal(decoded.request.version, 0);
  const op = (decoded.request as { operations: { envelope: unknown }[] }).operations[0];
  assert.equal(op?.envelope, null);
});

test("version 0 ignores an envelope field as unknown, and refuses a body of another version", () => {
  const wire = encodeRequestV0(pushRequest(0)) as { operations: Record<string, unknown>[] };
  const carried = {
    ...wire,
    operations: wire.operations.map((op) => ({ ...op, envelope: { sealed: "x" } })),
  };
  const decoded = decodeRequestV0(JSON.parse(JSON.stringify(carried)));
  assert.equal(decoded.kind, "request");
  assert.equal(decodeRequestV0({ ...wire, version: 1 }).kind, "malformed");
  assert.equal(decodeRequestV0("nope").kind, "malformed");
});

test("a version 0 entry has bare revision IDs, the epoch once, a deleted flag and no envelope", () => {
  const shown = presentEntryV0(entry("notes/a.md", "deleted"));
  assert.equal(shown.epoch, EPOCH);
  assert.equal(shown.seq, "12");
  assert.ok(!("envelope" in shown));
  const [revision] = shown.revisions as Record<string, unknown>[];
  assert.equal(revision?.revisionId, R1);
  assert.equal(revision?.deleted, true);
  assert.ok(!("state" in (revision as object)));
});

test("a page at version 0 reads back on the device as the version 1 entry", () => {
  const live = entry("notes/a.md");
  const at = (seq: bigint) => ({
    seq,
    check: historyCheckFromBytes(new Uint8Array(32)),
    epoch: EPOCH,
    tag: authTagFromBytes(new Uint8Array(32)),
  });
  const page = {
    version: 0,
    epoch: EPOCH,
    signedEpoch: null,
    requestCounter: 3n,
    kind: "pull-page",
    start: at(0n),
    end: at(12n),
    entries: [presentEntryV0(live)],
    more: false,
    remainingBeforePage: 1,
    head: at(12n),
    floor: 0n,
    continuation: null,
  };
  const wire = JSON.parse(JSON.stringify(VERSION_ZERO_CODEC.encodeResponse(page as never)));
  const decoded = decodeResponseV0(wire);
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.reason);
  if (!decoded.ok || decoded.value.kind !== "pull-page") return;
  assert.equal(decoded.value.version, 0);
  assert.deepEqual(decoded.value.entries, [presentEntryV1(live)]);
});

test("FR-090: version 0 cannot represent a path outside printable ASCII", () => {
  const { seq: _seq, ...ascii } = entry("notes/a.md");
  const { seq: _seq2, ...other } = entry("notes/café.md");
  assert.equal(canRepresentV0(ascii), true);
  assert.equal(canRepresentV0(other), false);
  assert.equal(VERSION_ZERO_CODEC.canRepresent(other), false);
});

test("no shipped package imports the synthetic version 0", () => {
  const root = join(import.meta.dirname, "..", "..", "..");
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const at = join(dir, name);
      if (statSync(at).isDirectory()) walk(at);
      else if (name.endsWith(".ts") && readFileSync(at, "utf8").includes("version-zero")) {
        found.push(at);
      }
    }
  };
  for (const pkg of ["protocol", "device-core", "server-core"]) walk(join(root, pkg, "src"));
  assert.deepEqual(found, []);
});

test("a device at version 0 and one at version 1 sync through one server", () => {
  const run = new ScriptedRun({
    protocol: {
      registry: versionZeroRegistry(),
      wires: [VERSION_ZERO_WIRE],
      deviceVersions: { B: [0] },
    },
  });
  const save = (device: string, path: string, text: string): ScriptedStep => ({
    kind: "save",
    device,
    path: path as VaultPath,
    content: utf8Encode(text),
    derived: "local",
  });
  run.apply({ kind: "settle" });
  run.apply(save("A", "notes/a.md", "from A"));
  run.apply({ kind: "settle" });
  run.apply(save("B", "notes/b.md", "from B"));
  run.apply({ kind: "settle" });
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  const text = (device: string, path: string) =>
    new TextDecoder().decode(run.localBytes(device, path as VaultPath) ?? new Uint8Array());
  assert.equal(text("B", "notes/a.md"), "from A");
  assert.equal(text("A", "notes/b.md"), "from B");
  const versions = (device: string) =>
    new Set(
      run.wire.flatMap((r) =>
        r.event === "request-sent" && r.device === device ? [r.request.version] : [],
      ),
    );
  assert.deepEqual([...versions("B")], [0], "B sends every request at version 0");
  assert.deepEqual([...versions("A")], [1]);
  const answeredB = run.wire.flatMap((r) =>
    r.event === "response-arrived" && r.device === "B" ? [r.response.version] : [],
  );
  assert.ok(answeredB.length > 0 && answeredB.every((v) => v === 0), "B is answered at 0");
});

test("a device's protocol versions change only while it is down, and take effect at its restart", () => {
  const run = new ScriptedRun({
    protocol: { registry: versionZeroRegistry(), wires: [VERSION_ZERO_WIRE] },
  });
  run.apply({ kind: "settle" });
  assert.throws(() =>
    run.apply({ kind: "device-protocol-versions", device: "B", versions: [VERSION_ZERO] }),
  );
  run.apply({ kind: "crash", node: "B" });
  run.apply({ kind: "device-protocol-versions", device: "B", versions: [VERSION_ZERO] });
  const from = run.wire.length;
  run.apply({ kind: "restart", node: "B" });
  run.apply({ kind: "settle" });
  const sent = run.wire
    .slice(from)
    .flatMap((r) => (r.event === "request-sent" && r.device === "B" ? [r.request.version] : []));
  assert.ok(sent.length > 0 && sent.every((version) => version === VERSION_ZERO));
  assert.deepEqual(run.finish().violations, []);
});
