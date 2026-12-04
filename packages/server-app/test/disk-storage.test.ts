/** The server on the real storage: what a restart keeps, what is refused, and what fails softly. */
import assert from "node:assert/strict";
import { cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type TestContext, test } from "node:test";
import {
  type DeviceId,
  type EpochId,
  type OperationId,
  sha256ContentHash,
  type VaultId,
} from "@obsidockd/protocol";
import { createHarness, failedKitCases, type KitReport } from "@obsidockd/protocol/testing";
import type { OwnerAlert, ServedState } from "@obsidockd/server-core";
import {
  type AlertSinkSubject,
  type AuthPortSubject,
  type BatchAnswer,
  type DeleteAnswer,
  type DeleteGuardSubject,
  type RestoreEvidenceSubject,
  runAlertSinkConformance,
  runAuthPortConformance,
  runDeleteGuardConformance,
  runRestoreEvidenceConformance,
} from "@obsidockd/server-core/testing";
import { FileEvidence, UPLOAD_LIMITS } from "@obsidockd/server-store";
import { Logger } from "#src/log.js";
import { CODE_LIFETIME_MS, PairingCodes, WRONG_TRIES } from "#src/pairing.js";
import { DailyDeleteGuard, DELETES_PER_DAY, RecordedAlerts } from "#src/standins.js";
import type { Storage } from "#src/storage.js";
import { post, startApp, until } from "./support/app.js";
import { dataDirectory, openOn, plainFiles } from "./support/disk.js";
import {
  createOperation,
  deleteOperation,
  newOperationId,
  RawDevice,
} from "./support/raw-device.js";

const EPOCH = "6d5f7a30-0d3a-4c5b-8e7f-1a2b3c4d5e6f" as EpochId;
const about = { deviceName: "phone", platform: "ios", pluginVersion: "0.1.0" };
const DAY_MS = 24 * 60 * 60 * 1000;

/** A storage that can be opened again, as after a crash of the process. */
function reopening(directory: string): { storage: () => Storage; reopen: () => Storage } {
  let storage = openOn(directory);
  return {
    storage: () => storage,
    reopen: () => {
      void storage.close();
      storage = openOn(directory);
      return storage;
    },
  };
}

// The kits of the ports the server itself provides.

test("the durable tokens pass the AuthPort kit", async (t) => {
  interface Subject extends AuthPortSubject {
    reopen(): Subject;
  }
  const make = (): Subject => {
    const disk = reopening(dataDirectory());
    t.after(() => disk.storage().close());
    const epochs = new Map<DeviceId, EpochId>();
    const issued = new Map<string, DeviceId>();
    const seen: DeviceId[] = [];
    const over = (): Subject => {
      const { tokens } = disk.storage();
      return {
        auth: {
          authenticate: (token, vault) => {
            const answer = tokens.authenticate(token, vault);
            if (answer.kind === "valid") seen.push(answer.device);
            return answer;
          },
          bindLineage: (device, lineage) => tokens.bindLineage(device, lineage),
        },
        issueUnder: (device, epoch) => void epochs.set(device, epoch),
        tokenFor: (device, vault) => {
          const facts = {
            device,
            vault,
            name: "",
            platform: "",
            pluginVersion: "",
            pairedAtMs: 0,
          };
          const token = tokens.issue(facts, epochs.get(device) ?? EPOCH);
          issued.set(token, device);
          return token;
        },
        revoke: (token) => void tokens.revoke(issued.get(token) ?? ""),
        boundLineages: (device) => tokens.boundLineages(device),
        recordedDevices: () => seen,
        reopen: () => {
          disk.reopen();
          return over();
        },
      };
    };
    return over();
  };
  const report = await runAuthPortConformance(
    createHarness<AuthPortSubject>({ make, reopen: (subject) => (subject as Subject).reopen() }),
  );
  assert.equal(report.cases.length, 7);
});

test("the durable guard passes the DeleteGuardPort kit, but for the owner's answer", async (t) => {
  interface Subject extends DeleteGuardSubject {
    reopen(): Subject;
  }
  const make = (): Subject => {
    const disk = reopening(dataDirectory());
    t.after(() => disk.storage().close());
    const operations = new Map<OperationId, DeleteAnswer>();
    const batches = new Map<string, BatchAnswer>();
    // The kit scripts answers. Ours come from counts, so only the limit can be scripted: 0 holds.
    const over = (): Subject => {
      const { records } = disk.storage();
      assert.ok(records);
      const asked = new Set<string>();
      const guard = (hold: boolean) =>
        new DailyDeleteGuard(Date.now, records, hold ? 0 : Number.MAX_SAFE_INTEGER);
      return {
        guard: {
          consult: (request) => {
            asked.add(request.operationId);
            const scripted = operations.get(request.operationId);
            const answer = guard(scripted?.kind === "hold").consult(request);
            return answer.kind === "hold" && scripted?.kind === "hold"
              ? { kind: "hold", holdId: named(answer.holdId, scripted.holdId) }
              : answer;
          },
          consultDiskChanges: (batch) =>
            guard(batches.get(batch.batchId)?.kind === "hold").consultDiskChanges(batch),
        },
        scriptOperation: (id, answer) => {
          if (!operations.has(id)) operations.set(id, answer);
        },
        scriptBatch: (id, answer) => {
          if (!batches.has(id)) batches.set(id, answer);
        },
        ownerDecides: () => {},
        devicePairsAgain: () => {},
        counted: (vault) => {
          const all = ["batch-held", "batch-free", "batch-one"]
            .map((id) => records.guardedBatch(vault, id))
            .filter((entry) => entry !== null);
          return {
            operations: records.deletesSince(vault, 0),
            edited: all.reduce((sum, entry) => sum + entry.edited, 0),
            created: all.reduce((sum, entry) => sum + entry.created, 0),
          };
        },
        reopen: () => {
          disk.reopen();
          return over();
        },
      };
    };
    /** The guard names its own holds, so each is given the name the kit scripted for it, once. */
    const names = new Map<string, string>();
    const named = <T extends string>(own: T, scripted: T): T => {
      if (!names.has(own)) names.set(own, scripted);
      return names.get(own) as T;
    };
    return over();
  };
  const failed = await failedKitCases(() =>
    runDeleteGuardConformance(
      createHarness<DeleteGuardSubject>({
        make,
        reopen: (subject) => (subject as Subject).reopen(),
      }),
    ),
  );
  // The core itself applies a delete the owner accepted and records its operation, so it never asks
  // the guard about it again, and the port has no call that tells the guard.
  assert.deepEqual(failed, ["a hold stays valid until the owner decides"]);
});

test("the evidence passes its kit, but for the volume check that does not exist yet", async (t) => {
  interface Subject extends RestoreEvidenceSubject {
    reopen(): Subject;
  }
  const open = new Set<FileEvidence>();
  t.after(() => {
    for (const evidence of open) evidence.close();
  });
  const make = (): Subject => {
    const directory = dataDirectory();
    let journal: ServedState | null = null;
    const loadBoot = () =>
      ({
        vaults: (journal?.vaults ?? []).map((vault) => ({ ...vault, vaultId: vault.vault })),
      }) as never;
    const over = (): Subject => {
      const evidence = new FileEvidence(directory, { loadBoot });
      open.add(evidence);
      const set = (state: ServedState): void => {
        journal = state;
      };
      return {
        evidence,
        commitJournal: set,
        restoreOlderJournal: set,
        reportProblem: () => {},
        reopen: () => {
          evidence.close();
          open.delete(evidence);
          return over();
        },
      };
    };
    return over();
  };
  const failed = await failedKitCases(() =>
    runRestoreEvidenceConformance(
      createHarness<RestoreEvidenceSubject>({
        make,
        reopen: (subject) => (subject as Subject).reopen(),
      }),
    ),
  );
  assert.deepEqual(failed, [
    "a volume or journal problem is reported first as a hold",
    "adopting a volume ends wrong-volume durably",
    "once a recovery finishes the journal is compared again",
  ]);
});

test("recorded alerts pass the AlertSink kit, and the oldest go past the limit", async (t) => {
  const make = (): AlertSinkSubject => {
    const storage = openOn(dataDirectory());
    t.after(() => storage.close());
    const { records } = storage;
    assert.ok(records);
    let broken = false;
    const log = new Logger("warn", () => {
      if (broken) throw new Error("no display");
    });
    return {
      breakDisplay: () => {
        broken = true;
      },
      sink: new RecordedAlerts(log, records),
      received: () => records.alerts().map(({ alert }) => alert as OwnerAlert),
    };
  };
  const report: KitReport = await runAlertSinkConformance(
    createHarness<AlertSinkSubject>({ make, reopen: make }),
  );
  assert.ok(report.cases.length > 0);
});

// Restarts.

async function restarted(
  t: TestContext,
  directory: string,
  options: Partial<Parameters<typeof startApp>[1]> = {},
) {
  return startApp(t, { storage: openOn(directory), ...options });
}

/** The same device after the server's restart, at its new address. */
function moved(device: RawDevice, url: string): RawDevice {
  const back = new RawDevice(url, device.paired);
  Object.assign(back, { epoch: device.epoch, lineage: device.lineage, cursor: device.cursor });
  back.counter = device.counter;
  return back;
}

test("a restart keeps devices, files, removals, the secret and the epoch", async (t) => {
  const directory = dataDirectory();
  const first = await restarted(t, directory);
  const device = new RawDevice(first.url, await first.pair());
  const removed = new RawDevice(first.url, await first.pair());
  await device.join();
  await removed.join();
  const created = await device.create("notes/a.md", "hello");
  assert.equal(created.result?.outcome, "committed");
  first.storage.tokens.revoke(removed.paired.device);
  await first.stop();

  const again = await restarted(t, directory);
  const back = moved(device, again.url);
  assert.equal((await back.ask("report", "report-accepted")).epoch, device.epoch?.epoch);
  const page = await back.pull();
  assert.equal(page.entries.length, 1);
  const gone = moved(removed, again.url);
  const answer = await gone.ask("report", "rejection");
  assert.equal(answer.code, "not-authorized");
  assert.deepEqual(
    again.storage.tokens.list().map((row) => row.removed),
    [false, true],
  );
  assert.deepEqual([...plainFiles(directory)], [["notes/a.md", "hello"]]);
  // The token itself is nowhere on the disk.
  const token = Buffer.from(device.paired.token);
  for (const area of ["db", "evidence"]) {
    for (const name of readdirSync(path.join(directory, area))) {
      if (name.startsWith(".")) continue;
      assert.ok(!readFileSync(path.join(directory, area, name)).includes(token), name);
    }
  }
});

test("a pairing code made before a restart works after it, once, and wrong tries still count", async (t) => {
  const directory = dataDirectory();
  let now = 1_000_000;
  const disk = reopening(directory);
  t.after(() => disk.storage().close());
  const codes = (): PairingCodes => new PairingCodes(() => now, disk.storage().records);
  const made = codes();
  const pairing = made.create("notes", "phone");
  const other = made.create("notes", null);
  assert.ok(pairing && other);
  for (let i = 0; i < WRONG_TRIES; i++) made.redeem("WRONGCODE");
  disk.reopen();
  let after = codes();
  assert.equal(after.redeem(pairing.shortCode).kind, "refused", "wrong tries were remembered");
  assert.deepEqual(after.redeem(pairing.longCode), {
    kind: "ok",
    vault: "notes",
    deviceName: "phone",
    replaces: null,
  });
  disk.reopen();
  after = codes();
  assert.deepEqual(after.redeem(pairing.longCode), { kind: "refused", reason: "code-used" });
  now += CODE_LIFETIME_MS;
  assert.deepEqual(after.redeem(other.longCode), { kind: "refused", reason: "code-invalid" });
  assert.equal(disk.storage().records?.pairings().length, 0, "expired codes go");
  const stored = readFileSync(path.join(directory, "db", "obsidockd.sqlite-wal"));
  assert.ok(!stored.includes(pairing.longCode) && !stored.includes(pairing.shortCode));
});

test("the delete guard still counts after a restart, and the owner sees what it holds", async (t) => {
  const directory = dataDirectory();
  const deletes = async (device: RawDevice, names: readonly string[]): Promise<string[]> => {
    const outcomes: string[] = [];
    for (const name of names) {
      const { result } = await device.create(name, name);
      const base = result?.revision;
      assert.ok(base && result?.file);
      const pushed = await device.push([deleteOperation(result.file, base)]);
      outcomes.push(pushed.results[0]?.outcome ?? "none");
    }
    return outcomes;
  };
  const names = (from: number, to: number): string[] =>
    Array.from({ length: to - from }, (_, i) => `n${from + i}.md`);
  const first = await restarted(t, directory);
  const device = new RawDevice(first.url, await first.pair());
  await device.join();
  const before = await deletes(device, names(0, DELETES_PER_DAY - 1));
  assert.ok(before.every((outcome) => outcome === "committed"));
  await first.stop();

  const again = await restarted(t, directory);
  const back = moved(device, again.url);
  // A new pairing gives no fresh allowance either.
  const fresh = new RawDevice(again.url, await again.pair());
  await fresh.join();
  assert.deepEqual(await deletes(fresh, ["x.md"]), ["committed"]);
  assert.deepEqual(await deletes(back, ["y.md"]), ["delete-held"]);
  const { overview } = again.storage;
  assert.deepEqual(
    overview?.holds("notes").map((hold) => hold.path),
    ["y.md"],
  );
  assert.equal(overview?.summary("notes").openHolds, 1);
  await again.stop();

  const third = await restarted(t, directory);
  const hold = third.storage.overview?.holds("notes")[0];
  assert.ok(hold);
  const accepted = await third.app.driver.ownerAction({
    action: "accept-hold",
    vault: "notes",
    target: hold.holdId,
    base: null,
    head: null,
  });
  assert.equal(accepted?.kind, "done");
  assert.ok(!plainFiles(directory).has("y.md"));
});

test("a restored older journal gets a new epoch, and its devices wait for the owner", async (t) => {
  const directory = dataDirectory();
  const first = await restarted(t, directory);
  const device = new RawDevice(first.url, await first.pair());
  await device.join();
  await device.create("a.md", "1");
  await first.stop();
  const backup = `${directory}-backup`;
  cpSync(path.join(directory, "db"), backup, {
    recursive: true,
    filter: (name) => !path.basename(name).startsWith(".obsidockd-lock"),
  });
  const second = await restarted(t, directory);
  await moved(device, second.url).create("b.md", "2");
  await second.stop();

  rmSync(path.join(directory, "db"), { recursive: true });
  cpSync(backup, path.join(directory, "db"), { recursive: true });
  const third = await restarted(t, directory);
  const answer = await moved(device, third.url).ask("report", "rejection");
  assert.equal(answer.code, "device-suspended");
  assert.notEqual(answer.epoch, device.epoch?.epoch);
  assert.ok(third.lines.some((line) => line.includes("owner-alert")));
  await third.stop();
  // The new epoch was accepted, so the next start assigns no other.
  const fourth = await restarted(t, directory);
  assert.equal(fourth.app.driver.epoch(), answer.epoch);
  const confirmed = await fourth.app.driver.ownerAction({
    action: "confirm-device-list",
    vault: null,
    target: null,
    base: null,
    head: null,
  });
  assert.equal(confirmed?.kind, "done");
  const after = await moved(device, fourth.url).ask("report", "rejection");
  assert.equal(after.code, "epoch-mismatch", "its token works again");
});

test("after the whole folder is restored, sync waits for the owner's two answers", async (t) => {
  const directory = dataDirectory();
  const first = await restarted(t, directory);
  const device = new RawDevice(first.url, await first.pair());
  await device.join();
  await device.create("a.md", "1");
  await first.stop();
  const backup = `${directory}-backup`;
  cpSync(directory, backup, { recursive: true });
  const second = await restarted(t, directory);
  const ahead = moved(device, second.url);
  await ahead.create("b.md", "2");
  await ahead.pull();
  await second.stop();

  rmSync(directory, { recursive: true });
  cpSync(backup, directory, { recursive: true });
  const third = await restarted(t, directory);
  const answer = await moved(ahead, third.url).ask("report", "rejection");
  assert.ok(["cursor-outside-history", "sync-unavailable"].includes(answer.code), answer.code);
  await until(() => third.app.driver.phase().kind === "held", "sync waits for the owner");
  const act = (action: "confirm-restore" | "confirm-device-list") =>
    third.app.driver.ownerAction({ action, vault: null, target: null, base: null, head: null });
  assert.equal((await act("confirm-restore"))?.kind, "done");
  await until(() => third.app.driver.phase().kind === "serving", "it serves again");
  const suspended = await moved(ahead, third.url).ask("report", "rejection");
  assert.equal(suspended.code, "device-suspended");
  assert.equal(third.storage.overview?.devicesSuspended(), true);
  assert.equal((await act("confirm-device-list"))?.kind, "done");
  assert.equal(third.storage.overview?.devicesSuspended(), false);
  const back = await moved(ahead, third.url).ask("report", "rejection");
  assert.equal(back.code, "epoch-mismatch");
});

test("a file put into the folder while the server was down is taken in at the start", async (t) => {
  const directory = dataDirectory();
  const first = await restarted(t, directory);
  const device = new RawDevice(first.url, await first.pair());
  await device.join();
  await device.create("a.md", "1");
  await first.stop();
  writeFileSync(path.join(directory, "vaults", "notes", "by-hand.md"), "typed");
  rmSync(path.join(directory, "vaults", "notes", "a.md"));
  const again = await restarted(t, directory);
  const summary = again.storage.overview?.summary("notes");
  assert.equal(summary?.files, 2, "the new file is one, and the missing one is not deleted");
  assert.deepEqual(
    again.storage.overview?.findings("notes").map((one) => one.category),
    ["missing"],
  );
  const ready = again.lines.find(
    (line) => line.includes('"vault-ready"') && line.includes("notes"),
  );
  assert.match(ready ?? "", /"files":2.*"findings":1/);
});

// Limits.

test("more than 200 operations or offers are refused before the core sees them", async (t) => {
  const app = await restarted(t, dataDirectory());
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  const hash = await device.upload(new TextEncoder().encode("x"));
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => createOperation(`f${i}.md`, hash, 1));
  const refused = await device.send(device.body("push", { operations: many(201) }));
  assert.equal(refused.status, 413);
  assert.equal(refused.body.error, "too-large");
  assert.equal(app.storage.overview?.summary("notes").files, 0);
  device.counter--;
  const held = Array.from({ length: 20_001 }, (_, i) => `sha256:${`${i}`.padStart(64, "0")}`);
  assert.equal((await device.send(device.body("confirm-held", { hashes: held }))).status, 413);
  device.counter--;
  const { result } = await device.create("a.md", "x");
  const member = { file: result?.file, base: result?.revision, toPath: "b.md" };
  const twice = {
    kind: "folder-move",
    operationId: newOperationId(),
    envelope: null,
    members: [member, { ...member, toPath: "c.md" }],
  };
  const repeated = await device.send(device.body("push", { operations: [twice] }));
  assert.deepEqual([repeated.status, repeated.body.error], [400, "malformed"]);
  device.counter--;
  const taken = await device.push(many(200));
  assert.ok(taken.results.every((one) => one.outcome === "committed"));
});

test("uploads are limited for each device and in all, and small ones still pass", async (t) => {
  const directory = dataDirectory();
  const uploadLimits = {
    ...UPLOAD_LIMITS,
    deviceBytes: 1_000_000,
    totalBytes: 1_500_000,
    smallBytes: 10_000,
    deviceSessions: 4,
    chunks: 1_000,
  };
  const storage = openOn(directory, { uploadLimits });
  const app = await startApp(t, { storage });
  const a = new RawDevice(app.url, await app.pair());
  const b = new RawDevice(app.url, await app.pair());
  await a.join();
  await b.join();
  let made = 0;
  const open = async (device: RawDevice, size: number, chunkSize = 65_536) => {
    const hash = `sha256:${(made++).toString(16).padStart(64, "0")}`;
    const body = { ...device.transferEnvelope(), kind: "upload-status", hash, size, chunkSize };
    const answer = await post(`${app.url}/sync/upload-status`, body, {
      token: device.paired.token,
    });
    return answer.status === 200 ? answer.body.state : `${answer.status} ${answer.body.error}`;
  };
  assert.equal(await open(a, 2_000_000), "open", "one upload of any size");
  assert.equal(await open(a, 20_000), "507 server-full", "no second large one");
  assert.equal(await open(a, 5_000), "open", "a note passes");
  assert.equal(await open(b, 600_000), "507 server-full", "everybody's total");
  assert.equal(await open(b, 5_000, 1), "507 server-full", "too many chunks");
  for (let i = 0; i < 4; i++) assert.equal(await open(b, 100), "open");
  assert.equal(await open(b, 100), "507 server-full", "too many at once");
  const alerts = storage.overview?.alerts(50).map(({ alert }) => alert.kind);
  assert.deepEqual(
    alerts?.filter((kind) => kind === "upload-refused").length,
    4,
    "told once for each device and reason",
  );
  // The store itself holds the same limit, whoever asks it.
  const command = { vault: "notes", device: b.paired.device, epoch: app.app.driver.epoch() };
  const direct = await storage.store.openUpload({
    ...command,
    hash: `sha256:${"f".repeat(64)}`,
    size: 100,
    chunkSize: 100,
  } as never);
  assert.equal(direct.state, "expired");
  // A removed device's uploads end.
  storage.uploads?.forget(a.paired.device);
  assert.equal(await open(b, 600_000), "507 server-full", "b still has its four");
  storage.uploads?.forget(b.paired.device);
  assert.equal(await open(b, 600_000), "open");
});

test("a nearly full disk first answers pushes with the quota, then refuses uploads", async (t) => {
  let free = 2 ** 40;
  const storage = openOn(dataDirectory(), { diskSpace: () => ({ free, total: 2 ** 34 }) });
  const app = await startApp(t, { storage });
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  free = 900 * 2 ** 20;
  const pushed = await device.create("a.md", "text");
  assert.equal(pushed.result?.outcome, "retry-later");
  assert.equal(pushed.result?.reason, "quota");
  free = 100 * 2 ** 20;
  await assert.rejects(device.upload(new TextEncoder().encode("more")), /507/);
  free = 2 ** 40;
  const again = await device.push([pushed.operation]);
  assert.equal(again.results[0]?.outcome, "committed");
});

test("abandoned uploads end after 7 days, and content in use stays", async (t) => {
  const directory = dataDirectory();
  let now = Date.now();
  const storage = openOn(directory, { nowMs: () => now });
  const app = await startApp(t, { storage });
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  const used = await device.create("a.md", "used");
  const loose = await device.upload(new TextEncoder().encode("never pushed"));
  const bytes = new Uint8Array(200_000).fill(7);
  const open = async (): Promise<unknown> => {
    const half = { hash: `sha256:${"a".repeat(64)}`, size: bytes.length, chunkSize: 65_536 };
    return (await device.askTransfer("upload-status", "upload-status", half)).state;
  };
  assert.equal(await open(), "open");
  const chunk = bytes.subarray(0, 65_536);
  const stored = await device.askTransfer("upload-chunk", "upload-chunk", {
    hash: `sha256:${"a".repeat(64)}`,
    index: 0,
    chunkHash: sha256ContentHash(chunk),
    bytes: Buffer.from(chunk).toString("base64"),
  });
  assert.deepEqual(stored.receivedChunks, [0]);
  const staged = (): number =>
    readdirSync(path.join(directory, "blobs", "uploads", "notes")).length;
  const held = (hash: string): boolean =>
    storage.retention.contentHeld("notes", hash as never) as boolean;
  now += 6 * DAY_MS;
  storage.retention.runMaintenance("notes" as VaultId);
  assert.equal(staged(), 1);
  assert.ok(held(loose));
  now += 2 * DAY_MS;
  storage.retention.runMaintenance("notes" as VaultId);
  assert.equal(staged(), 0, "the chunks are gone");
  assert.equal(held(loose), false, "content nothing used is gone");
  assert.ok(held(used.hash), "content a revision uses stays");
  assert.equal(await open(), "expired", "the device is told");
  assert.equal(await open(), "open");
  now += DAY_MS * 30;
  storage.retention.runMaintenance("notes" as VaultId);
  assert.ok(held(used.hash));
});

test("damaged content fails one download and tells the owner, and the server goes on", async (t) => {
  const directory = dataDirectory();
  const app = await restarted(t, directory);
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  const { hash } = await device.create("a.md", "content");
  await app.stop();
  const digest = hash.slice("sha256:".length);
  const blob = path.join(
    ...[directory, "blobs", "notes", "sha256", digest.slice(0, 2), digest.slice(2, 4), digest],
  );
  assert.equal(statSync(blob).size, 7);
  writeFileSync(blob, "CONTENT");
  const again = await restarted(t, directory);
  const back = moved(device, again.url);
  const ask = { source: { hash }, offset: 0, length: 100 };
  const answer = await back.askTransfer("download", "download", ask);
  assert.equal(answer.bytes, "", "no wrong byte leaves");
  await back.askTransfer("download", "download-not-held", ask);
  assert.equal(again.crashes.count, 0);
  await until(
    () =>
      again.storage.overview?.alerts(10).some(({ alert }) => alert.kind === "content-damaged") ===
      true,
    "the owner is told",
  );
});

test("pairing over HTTP survives a restart between the code and its use", async (t) => {
  const directory = dataDirectory();
  const first = await restarted(t, directory);
  const code = first.app.codes.create("notes", "from the owner");
  assert.ok(code);
  await first.stop();
  const again = await restarted(t, directory);
  const paired = await post(`${again.url}/pair`, { code: code.shortCode, ...about });
  assert.equal(paired.status, 200);
  assert.equal(again.storage.tokens.list()[0]?.name, "from the owner");
});
