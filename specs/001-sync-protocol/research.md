# Research: Sync Protocol (feature 001)

**Date**: 2026-11-18 | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

Every decision below uses the Decision, Rationale, Alternatives format, and every open technical question is resolved. Spec defects are listed in [plan.md](./plan.md#spec-defects-found).

**Evidence gathered on 2026-11-18.** Package versions and licences come from `npm view`. Node release dates come from `nodejs.org/dist/index.json` and the `nodejs/Release` schedule. Toolchain behaviour was checked with a throwaway prototype in a scratch directory outside this repository, on this machine's Node v24.19.0.

---

## A. Scope and repository shape

### R-1. Scope of this feature

**Decision.** This feature delivers six things: the shared protocol types and codecs, the sans-I/O device core, the sans-I/O server core, in-memory test doubles for every Table H interface, the deterministic simulation kernel, and the test and CI foundation. It delivers no running server and no plugin.

| Left to a later feature | Owner | What stands in here |
|---|---|---|
| Real HTTP and WebSocket transport, TLS | `device-pairing-and-auth`, `packaging-and-deploy` | Simulated network carrying encoded protocol messages |
| Real SQLite, blob store, plain-file writes, disk checks, retention algorithm | `server-storage-and-retention` | In-memory store with durable and volatile layers and crash points |
| Canonical paths | `path-canonicalization` | ASCII lower-casing double with a rejection list |
| Merge engine and validators | `merge-policy` | Scripted merge and validation double |
| Delete guard, recycle bin, held-item choices | `delete-safety` | Scripted guard and recording double |
| Tokens, pairing, suspension list | `device-pairing-and-auth` | Accept-all double with scripted suspension |
| Obsidian plugin, intent log, echo suppression, real hashing | `obsidian-plugin-client` | In-memory device store and vault double |
| Dashboard and alert display | `web-ui-foundation` | Recording alert sink |
| Fake-filesystem fuzzer, restored file tree, unmounted volume, full fault matrix | `simulation-harness` | Extension points on this kernel (FR-114) |

**Rationale.** The spec's Table H already draws this line, and decision S2 in the orchestration log places a minimal kernel in feature 1. Every one of the 388 scenarios states its baseline as scripted doubles, so none needs a real transport or disk.

**Alternatives considered.** Building real SQLite storage now was rejected: it would pull the `server-storage-and-retention` algorithm forward before its spec exists, and the constitution says that spec must define it. Testing only pure decision tables was rejected: FR-109 requires the real core to run under the kernel.

### R-2. Runtime target

**Decision.** Target **Node 24 LTS (Krypton)**. CI's primary version is exactly **24.22.3**, recorded in `.node-version`. `engines` allows `>=24.19.0 <25 || >=26.13.1 <27`, so this machine's v24.19.0 works. CI also runs the full test suite on 24.19.0 (the floor) and 26.13.1 (forward compatibility). `@types/node` is pinned to the 24 line, so an API that only exists in 26 fails the typecheck.

| Line | Status on 2026-11-18 | Latest | End of life |
|---|---|---|---|
| 24 Krypton | Maintenance LTS since 2026-10-20 | 24.22.3 | 2028-04-30 |
| 26 Lithium | Active LTS since 2026-10-28 | 26.13.1 | 2029-04-30 |

**Rationale.** Node 24 is what this machine has, so tests run here with nothing to install. No Node 26 feature is needed, because the core packages use no Node API at all. Support until April 2028 outlasts the MVP. The forward-compatibility job means `packaging-and-deploy` can choose Node 26 for the production image without changing code.

**Alternatives considered.** Targeting 26 now would give a year more support but would require a second runtime on this machine for no present benefit. Node 22 (Jod) ends in April 2027 and is too short-lived.

### R-3. Running TypeScript: compile first, then run JavaScript

**Decision.** `tsc -b` compiles each package into `dist/`. Tests and the kernel run the emitted JavaScript with `node --enable-source-maps`. Node's built-in TypeScript support is not used.

**Rationale.** This is a measured constraint. This machine's Node is a distribution build with `process.features.typescript === false`, and running a `.ts` file fails with `ERR_UNKNOWN_FILE_EXTENSION`, even with `--experimental-strip-types`. Native type stripping therefore cannot be the mechanism if tests must run here. Compiling works on every Node build, needs no extra dependency, and took 0.55 s for the prototype workspace (0.31 s incremental). `erasableSyntaxOnly` stays on so the code remains compatible with type stripping later.

**Alternatives considered.** `tsx` 4.23.15 was rejected because it adds esbuild and a second TypeScript interpretation that typecheck does not cover. Requiring an official Node binary on this machine was rejected because the tests must run on what is installed.

### R-4. Package manager and workspace mechanics

**Decision.** npm workspaces with a committed `package-lock.json` (lockfile v3). `.npmrc` sets `save-exact=true`, `ignore-scripts=true` and `engine-strict=true`. CI installs with `npm ci`. Package `exports` point at `dist/src/*.js`. Tests reach internals through a package-local `#src/*` import map.

**Rationale.** npm ships with Node, so it adds no tool. The lockfile records the licence of every package, which the licence check reads. No chosen package needs an install script.

**Alternatives considered.** pnpm and Yarn are good tools but add a dependency without solving a problem this repository has.

### R-5. Monorepo layout and licence boundary

**Decision.** Six workspace packages. A package is on the MIT side if the plugin will import it.

| Package | Licence | Published to | May depend on |
|---|---|---|---|
| `packages/protocol` (`@obsidockd/protocol`) | MIT | Bundled into the plugin | Nothing |
| `packages/device-core` (`@obsidockd/device-core`) | MIT | Bundled into the plugin | `protocol` |
| `packages/server-core` (`@obsidockd/server-core`) | AGPL-3.0-only | Server | `protocol` |
| `packages/sim-kernel` (`@obsidockd/sim-kernel`) | AGPL-3.0-only | Private | `protocol`, `device-core`, `server-core` |
| `packages/scenarios` (`@obsidockd/scenarios`) | AGPL-3.0-only | Private | All of the above |
| `packages/repo-checks` (`@obsidockd/repo-checks`) | AGPL-3.0-only | Private | Nothing |

Test doubles follow the same line. Device-side doubles are at `@obsidockd/device-core/testing` (MIT). Server-side doubles are at `@obsidockd/server-core/testing` (AGPL). The rule is that dependencies only point from AGPL to MIT, never the reverse, in any dependency field including `devDependencies`. Table H interfaces used by both sides, or by the device alone, live in `protocol`, so the plugin can implement them without touching AGPL code. Server-only interfaces live in `server-core`.

The npm scope is never shown to users. The product name users see lives in one constant, `PRODUCT_NAME`, in `protocol`, as the constitution requires.

**Rationale.** The decision tables that decide outcomes are server logic, so they stay AGPL. Everything a device needs is MIT. Keeping the kernel on the AGPL side lets it import both cores legally, and it never ships.

**Alternatives considered.** One shared `core` package was rejected because it would force server logic into the plugin or AGPL into the plugin. A separate test-doubles package was rejected because a single package could not sit cleanly on one side of the licence line.

### R-6. Licence identifiers and enforcement

**Decision.** MIT packages declare `MIT`. Server-side packages declare `AGPL-3.0-only`. The root is private and declares `AGPL-3.0-only`. `repo-checks boundaries` fails CI if a workspace package uses any other value, or if an MIT package names an AGPL package in any dependency field, directly or transitively.

**Rationale.** O6 says AGPL-3.0 without "or later". `-only` is the literal reading, and it can be widened later, whereas `-or-later` cannot be narrowed.

**Alternatives considered.** `AGPL-3.0-or-later` is common but goes beyond what the owner decided.

### R-7. Enforcing "no Node or Electron APIs" in plugin code

**Decision.** Three independent automatic layers run on every MIT package, so one mistake cannot pass all three.

1. **Compiler.** MIT source projects compile with `"types": []` and `"lib": ["ES2023"]`. In the prototype, `node:fs`, `process`, `Buffer`, `setTimeout`, `document`, `require` and `crypto` each produced a compile error.
2. **Program audit.** `repo-checks boundaries` runs `tsc --listFilesOnly` on each MIT project and fails if the compiled program includes `@types/node`, an AGPL package, or any file outside the allowed packages.
3. **Token denylist.** A comment-aware and string-aware scanner rejects forbidden identifiers and import specifiers, in source and again in each MIT package's emitted JavaScript. It covers `electron`, every Node built-in, every `declare` of a value, `globalThis`, `window`, `self`, `eval`, `Function`, `Reflect`, `.constructor`, non-literal `import(`, `Date`, `Math.random` and `@ts-ignore`. `Math.random` and `Date` are in the ES library, so the compiler alone cannot catch them.

Biome's `noNodejsModules`, `noRestrictedGlobals` and `noTsIgnore` rules give editors the same feedback early. Each layer has fixture tests proving it rejects a planted violation.

**Rationale.** The compiler is the strongest check but can be bypassed by an ambient declaration. The scanner closes that gap. Static checks catch mistakes and the ordinary bypasses, and deliberate obfuscation is left to the review gate. The rule keys off the `license` field, so the future plugin package inherits it by being MIT.

**Alternatives considered.** Using the TypeScript compiler's JavaScript API for an AST check was rejected: TypeScript 7 ships a native compiler and its JavaScript API is only under `typescript/unstable/*`. Bundling with `platform: browser` adds esbuild and only finds problems in reachable code.

---

## B. Sans-I/O architecture

### R-8. Shape of the state machines

**Decision.** Both cores implement one interface: `step(state, input, env) -> { state, effects }`. `step` is synchronous and returns effects as plain data. A driver performs each effect and feeds the result back as the next input. The core never calls I/O.

- **Effects** cover everything that touches durable state or the outside world, including reads.
- **`env`** supplies only randomness, and for the server its clock. These are infallible and leave no durable trace.
- **Pure policies** (path checks, conflict-copy path, hashing and message authentication) are injected at construction, because they are deterministic functions.

Full rules are in [contracts/machine-interface.md](./contracts/machine-interface.md).

**Rationale.** This satisfies Principle XII and FR-109 literally: the core cannot reach a clock, network or disk because it holds no reference to one. Because reads are effects, a real async adapter can be added later without changing the core. Because effects are data, the kernel can record, reorder, drop or crash around them.

**Alternatives considered.** Generators were rejected because their suspended state cannot be inspected or digested for the trace. Synchronous storage ports were rejected because IndexedDB on the device is asynchronous, and the two cores should share one model.

### R-9. Modelling a crash at every step of the write order

**Decision.** The write order is structural. A step that emits a durable effect emits only that effect, and the next effect is emitted only after its result arrives. The kernel's driver throws if a step breaks this rule. A crash discards the machine's state and everything in flight. The store double then drops anything not flushed, and the machine restarts from a `start` input.

Named crash points cover each boundary:

| Point | Boundary | Scenarios |
|---|---|---|
| `S1-received` | Request received, nothing stored | SP-010, SP-015, SP-018, SP-021 |
| `S2-content-stored` | Blob durable, journal not committed | SP-011 |
| `S3-commit-unflushed` | Commit written but not flushed, so it is lost | SP-216 (planted) |
| `S4-committed` | Journal flushed, plain file not applied | SP-012, SP-016, SP-019 |
| `S5-plain-partial` | Inside the plain-file change, including after some members of a folder move | SP-022 |
| `S6-plain-applied` | Plain file done, result not sent | SP-013, SP-017, SP-020, SP-023 |
| `S7-sent` | Result sent and lost | SP-014 |
| `S8-between-ops` | Between operations of one push | SP-024 |
| `S9` to `S11`, `B1` to `B4` | Request acceptance, lineage issue, owner actions and each startup step | SP-157, SP-164, SP-277 |
| `D1` to `D6`, `P1` to `P4`, `C1` to `C6` | Device queue, pull and cold-start steps | SP-025 to SP-027, SP-044, SP-055, SP-144 |

**Rationale.** Making order a property of the machine's shape means a later change cannot quietly send a result before the flush. The double's two layers let the kernel show what a real crash would lose.

**Alternatives considered.** Injecting crashes only at random was rejected: FR-110 requires every step, so the matrix is exhaustive and enumerated by a dry run ([R-17](#r-17-fault-injection-and-the-crash-point-matrix)).

### R-10. Atomic local steps on the device

**Decision.** Every durable device change is one `device-commit` effect holding one transaction. A vault change that must be atomic with it, such as the move in FR-041, is recorded in that transaction as an **intent** and applied afterwards. Intents replay idempotently on restart. The whole store carries one `storeStamp`, so a partly lost store is recognised at boot and leads to a cold-start reconcile (SP-262).

**Rationale.** A filesystem change and a database write cannot be truly atomic on a phone. A write-ahead intent gives the same guarantee, and the constitution requires an intent log. FR-063 requires that losing any part of local state is detected.

**Alternatives considered.** Separate stores without a stamp were rejected because a lost queue with a surviving cursor would look healthy.

---

## C. Numbers, identity and wire format

### R-11. Sequence numbers and other large values

**Decision.** Sequence numbers and nonce counters are branded `bigint` in memory and **decimal strings** on the wire. The later SQLite adapter must read them as `BigInt`. Counts and sizes stay as `number` and are rejected at decode time unless `Number.isSafeInteger` holds.

| Value | Largest realistic value | In memory | On the wire |
|---|---|---|---|
| Sequence, head, floor, cursor | Up to 2^63 - 1 | `Seq` (bigint) | Decimal string |
| Restart gap | 2^33 | bigint | Never sent |
| Nonce counter | Up to 2^63 - 1 | `Counter` (bigint) | Decimal string |
| File size, offsets, chunk index | Below 2^53 | number, checked | JSON number |
| Entry counts, lag, page sizes | Below 2^53 | number, checked | JSON number |
| Server time in ms | Below 2^53 | number, checked | JSON number |

Lag is a count of journal entries, never a subtraction of sequences (FR-115). If the next sequence would pass 2^63 - 1, the server assigns nothing, raises a sync hold and alerts the owner.

**Rationale.** Each server start adds 2^32 to 2^33, so a sequence passes 2^53 after at most about 2.1 million starts, and sooner if the gap is drawn high (1,048,576 starts at the maximum gap). `JSON.parse('9007199254740993')` returned `9007199254740992` here, so a JSON number would silently corrupt a sequence. A corrupted cursor would look like a history mismatch and stop sync. TypeScript refuses to mix `bigint` with `number`, so the compiler catches arithmetic mistakes. The 63-bit limit allows about a billion server starts.

**Alternatives considered.** Numbers with a safe-integer check would fail after enough restarts. A custom 64-bit class would add code for nothing `bigint` lacks.

### R-12. Identifiers and hashing

**Decision.** Operation, file, revision, lineage, cold-start and hold IDs are 16 random bytes in unpadded base64url. The server epoch is a version 4 UUID, because the constitution names a UUID. Content hashes are SHA-256, written `sha256:<64 lowercase hex>`.

**Rationale.** FR-019 requires at least 128 bits of randomness, and a version 4 UUID has only 122, so UUIDs cannot be used for operation IDs. Random revision and file IDs also meet FR-001 and FR-004 after an undetected rollback, because nothing derives them from the journal. A restored history is caught by the history check, not by the randomness of these IDs.

**Alternatives considered.** Sequence-derived revision IDs were rejected because a rolled-back server would issue them again.

### R-13. Journal positions and history checks

**Decision.** A journal position is `{ seq, check, epoch, tag }`.

- `check` is a hash chain: `SHA-256(domain || previous check || seq as 8 bytes || entry digest)`.
- `epoch` is the epoch the position was issued under (FR-010).
- `tag` is `HMAC-SHA-256(secret, domain || vault || device || epoch || seq || check)`. Epochs and lineages carry similar tags.
- A **position record** `(seq, check)` stays from the retention floor to the head, even when compaction removes the entry itself. Creating a vault writes the record for sequence 0.

A position is authentic if its tag verifies (check 4a). At or above the floor, it belongs to the current history if a position record at that sequence has the same check (check 4b). An absent record counts as different, which is how SP-161 is rejected. A position below the floor is not compared (FR-079), so a device past retention receives `cursor-expired`.

**Rationale.** A hash chain gives exactly the property the spec defines: two histories share a value at a sequence only if they are identical up to it. Binding the tag to the device means one device's position cannot be replayed by another. Keeping position records through compaction meets FR-010.

**Alternatives considered.** Sending the bare sequence was rejected because it cannot detect a different history. Storing only the latest chain value was rejected because older cursors could not be verified.

### R-14. Wire format

**Decision.** Messages are UTF-8 JSON, encoded and decoded by hand-written codecs in `protocol`. Decoding runs in two stages. The first tolerantly reads the fields Table R needs. The second validates the body at check 11. Unknown fields are ignored. Digests and tags use a separate canonical byte encoding, never `JSON.stringify` output. Every simulated message passes through the real codec.

**Rationale.** Table R evaluates identity checks before well-formedness (check 11), so a request must be partly readable before it is fully validated. Passing every simulated message through the codec means a `bigint` mistake fails in tests rather than in production.

**Alternatives considered.** `zod` 4.6.7 was rejected: it adds 6 MB to a plugin that must stay small. Protobuf and CBOR need extra tooling and make traffic harder to inspect.

### R-15. Protocol versions before a previous version exists

**Decision.** Production ships version **1** with `previous: null`. Version handling is a registry of version codecs passed in at construction. Tests and the kernel's `mixed-version` profile register a **synthetic version 0** from `packages/sim-kernel/src/testing/version-zero.ts`, which no shipped package imports, so that the N-1 scenarios (SP-174, SP-177 to SP-180) exercise the real negotiation, presentation and `not-representable` paths.

**Rationale.** The first release has no earlier version, yet these scenarios must pass. A synthetic codec tests the real machinery without inventing a shipped version. This is recorded as spec defect D2.

**Alternatives considered.** Shipping a fake version 0 in production was rejected because it would be a real, permanent compatibility burden. Deferring the scenarios was rejected because Principle XII requires every one.

---

## D. Simulation kernel

### R-16. Deterministic scheduler

**Decision.** The kernel is a single-threaded discrete-event simulator. A binary heap orders events by virtual time, then by insertion counter. The run never awaits. All randomness comes from named streams derived from the seed (xoshiro128** seeded through SplitMix32 with a hash of the stream's label).

Determinism is protected by the following rules:

- No real clock, randomness, timers or I/O. During a run the kernel replaces `Date`, `Math.random`, `performance`, timers, `fetch` and `crypto` with functions that throw.
- No locale-dependent or ICU-dependent operations (`localeCompare`, `Intl`, `normalize`, `toLocale*`). This machine's Node uses shared system libraries, so ICU results could differ between machines.
- Iteration only over arrays and insertion-ordered maps, with explicit tie-breaks.
- SHA-256 and HMAC implemented once in plain TypeScript in `@obsidockd/protocol` (MIT), used by the doubles and the kernel, and checked against `node:crypto` test vectors in a unit test. The device core hashes file content only through the `hash-content` effect.
- Golden trace digests for 20 seeds, compared on all three Node versions in CI.

**Rationale.** Named streams give SP-221 directly: a registered but disabled fault draws from its own stream, so other streams are unchanged. Never awaiting removes microtask ordering as a source of variation.

**Alternatives considered.** A single shared random stream was rejected because any new draw would shift every later decision and invalidate all recorded seeds.

### R-17. Fault injection and the crash-point matrix

**Decision.** Faults are registered types, each with an ID, its own random stream and an enabled flag. This feature registers message loss, duplication, reordering, delay, partition, server crash, device crash, device clock skew, restored older journal, `rebuild-journal`, device state loss, device clone, storage flush delay, secret loss, a dropped live-update connection, and a restored server reissuing a sequence the lost history used.

The crash matrix does not use seeds. A dry run of each scripted operation records every crash boundary reached. The matrix then reruns that operation once per boundary, crashes there, recovers, retries and checks all invariants. It covers create, edit, merge, conflict copy, move, folder move, delete and reconcile offer, plus startup, request acceptance and owner actions. A second crash is applied at every recovery step of every operation. CI fails if any named crash point is never reached.

**Rationale.** Enumerating from a dry run means a new write step joins the matrix automatically. The reachability check stops the matrix from silently shrinking.

**Alternatives considered.** A hand-written list of crash positions would fall out of date as soon as the write path changed.

### R-18. Checking invariants independently of the code under test

**Decision.** A **ghost ledger** in the kernel records what really happened, from outside the cores: each user edit and its content, each acknowledgement a device received, and each decision the server committed. Invariant checkers read the ledger and the doubles' true state, and share no logic with the cores. All 12 run after every run. Those that can be violated mid-run also run after every step. INV-9 reruns each seed with only device clocks changed and compares the results.

**Rationale.** A checker that reused the core's logic would inherit its bugs. FR-111 requires all 12 after every run, which includes INV-9, so each seed runs twice.

**Alternatives considered.** Running INV-9 on a sample of seeds would be cheaper but would not meet FR-111.

### R-19. Planted faults stay out of production code

**Decision.** Each of the 16 planted faults, which together cover all 12 invariants, is a wrapper in `sim-kernel` that alters inputs, effects or double behaviour at the machine boundary. Production packages contain no test hooks. Each planted fault has a scripted schedule that always triggers it, and the test requires the named invariant to fail, the seed to be reported and a replay to fail at the same step. Each also runs under the random workload and must be found within 200 seeds of its profile, which shows that random runs can find bugs.

**Rationale.** A fault flag in production code is itself a data-loss risk. The boundary is rich enough to express all of them ([contracts/simulation-kernel.md](./contracts/simulation-kernel.md#6-planted-faults)).

**Alternatives considered.** Compile-time flags in the cores were rejected because the tested code would then differ from the shipped code.

### R-20. Replay and regression seeds

**Decision.** `sim replay --seed N --profile P` reruns one seed and can write the full trace. A failure produces a fingerprint of invariant, step and trace digest, and CI uploads it as an artefact. A failing run also writes its decision log as a scripted schedule, labelled by protocol meaning. The fix adds the seed and the schedule to `packages/sim-kernel/regressions/`, and every CI run replays both on top of the seed budget.

**Rationale.** This meets FR-112 and Principle XII. A seed alone stops reaching the old failure once a fix changes the number of effects, and a labelled schedule keeps testing it. Regression seeds do not count toward the budget, so adding one never reduces coverage.

**Alternatives considered.** Automatic shrinking of failing schedules is useful but belongs to `simulation-harness`.

### R-21. Seed budget and expected CI time

**Decision.** The budget is **1,000 seeds per run**, recorded in `packages/sim-kernel/seed-budget.json`. The runner fails if it is configured with fewer. Lowering the number needs the owner's approval (O12). Until the repository is hosted, that approval is obtained by asking the owner directly and recording it in `docs/ORCHESTRATION-LOG.md`, and `repo-checks seed-budget` fails when the budget is lowered without a matching recorded approval.

**Expected time.** A cost model of one simulated event (heap operations, JSON encode and decode, a chain hash, two HMACs in plain JavaScript, a trace update) measured **24 microseconds per event on one thread** and 39 with four busy threads on this machine. This is a model, not the finished kernel, so the plan assumes three times that cost.

| Item | Estimate |
|---|---|
| Events per run | 10,000 typical, because every effect result is now a scheduled event. Random runs stop at 50,000 steps |
| Runs per seed | 2 (the second checks INV-9) |
| Total events | About 20 million |
| CPU time at 120 microseconds per event | About 40 minutes |
| Simulation job on 4 workers | **About 10 minutes** |
| Simulation job on 2 workers | About 20 minutes |
| Crash matrix | About 2 minutes |
| Job timeout | 30 minutes |

If real cost exceeds the timeout, the first response is to make runs cheaper or reduce events per run. The seed count stays at 1,000 unless the owner approves a change.

**Rationale.** The spec fixes the initial budget at 1,000, and the review in QC-REVIEW asks for a realistic budget. Seeds are independent, so they spread across worker threads without affecting determinism.

**Alternatives considered.** Running a smaller budget on pull requests and the full one nightly was rejected: SP-220 requires CI to run exactly the recorded number.

---

## E. Tests and CI

### R-22. Scenario traceability

**Decision.** All 388 scenarios live in `packages/scenarios/test/`, one file per user story. A helper, `scenario('SP-001', 'title', fn)`, is the only way to declare one, and it names the test `SP-001: title`. `repo-checks trace` fails CI unless all of the following hold:

1. The IDs parsed from `spec.md` match the IDs declared in test source exactly, with no missing and no unknown IDs.
2. Each ID is declared exactly once, by a literal string.
3. No scenario file imports `node:test` directly or uses `skip`, `todo` or `only`.
4. The JUnit report from the actual run shows each ID executed exactly once and passed.

The helper also fails any test that made no `world.expect` assertion, or whose kernel run ended with an invariant violation.

**Rationale.** The static check catches a missing test before running anything. The dynamic check catches a test that exists but never ran. The JUnit output of `node:test` was confirmed to carry the test name and skip state.

**Alternatives considered.** A hand-maintained mapping file would drift from the tests. A naming convention with no check would not meet Principle XII.

### R-23. Test runner

**Decision.** The built-in `node:test` runner and `node:assert/strict`.

**Rationale.** It is part of Node, runs the compiled tests, and provides JUnit and coverage output. Every test dependency removed is one less supply-chain risk.

**Alternatives considered.** `vitest` 5.1.0 adds 13 direct dependencies and a transform pipeline. `fast-check` 4.10.2 was rejected because the kernel already provides seeded generation and replay.

### R-24. Lint and format

**Decision.** Biome 2.6.8 for lint and format, plus the project-specific checks in `repo-checks`.

**Rationale.** Biome is one tool with no install script. Its only dependencies are 10 optional platform packages (MIT OR Apache-2.0), of which npm installs the one for the current machine. The rules this project needs most are architectural, and `repo-checks` covers those.

**Alternatives considered.** ESLint 10.15.0 with typescript-eslint 8.73.0 has the richest rules but brings dozens of transitive packages. oxlint 1.94.0 has no formatter.

### R-25. CI design

**Decision.** One GitHub Actions workflow, `.github/workflows/ci.yml`, runs on every push and pull request with `contents: read` permissions.

| Job | What it enforces |
|---|---|
| `dco` | Every commit in the range has a `Signed-off-by` trailer matching its author |
| `lint` | Biome, `boundaries`, `licences`, `seed-budget` |
| `typecheck` | `tsc -b` under strict settings |
| `unit` | Unit tests for every package, on 24.22.3, 24.19.0 and 26.13.1 |
| `scenario` | All 388 scenario tests, then `trace`. Runs after `simulation`, because SP-212 and SP-220 read its report |
| `simulation` | Exactly the recorded seed budget, regression seeds and schedules, crash matrix, golden digests |
| `planted` | Every planted fault, scripted and under the random workload |
| `golden` | The same trace digests on Node 24.19.0 and 26.13.1 |

Actions are pinned to full commit SHAs: `actions/checkout` v7.0.1 (`3d3c42e5aac5ba805825da76410c181273ba90b1`), `actions/setup-node` v7.1.0 (`949feb2413d6458794dcd2491c4babbbce0c15c1`) and `actions/upload-artifact` v7.0.2 (`cf430e030ddbb5b0abf93d22962f4752f3646cd9`).

**DCO.** `repo-checks dco` reads commits with `git log` and checks every commit in the range, including merge commits. The sign-off must match the author's name and email. All 6 commits now on this branch pass that rule.

**Rationale.** Separate jobs show exactly which gate failed. The constitution's CI gate lists these checks, and pinning actions to SHAs applies the dependency rule to CI itself.

**Alternatives considered.** The hosted DCO GitHub App was rejected because it is a third-party service outside the repository and cannot be run locally.

### R-26. Plugin dependency licence check

**Decision.** `repo-checks licences` starts from every MIT workspace package, walks `dependencies`, `optionalDependencies` and `peerDependencies` through `package-lock.json`, and evaluates each package's SPDX expression. The allow-list is exactly MIT, BSD-2-Clause, BSD-3-Clause, ISC, Apache-2.0, 0BSD and Unlicense. `OR` needs one allowed branch and `AND` needs all branches. A missing licence, `UNLICENSED`, `SEE LICENSE IN`, a `WITH` exception or an unknown identifier fails. WASM is detected by content, including base64, hex, escaped or numeric forms embedded in JavaScript, and any use of `WebAssembly`. MIT workspace packages are scanned too, and a package in scope that is not installed is fetched by its lockfile hash. Each occurrence must be declared in `licences/wasm-manifest.json` with its hash, exact source revision and the licence of every linked component.

**Rationale.** A check written for this project is small, testable with fixtures, and needs no dependency. The MIT packages have no third-party dependencies today, so the check is proven with fixtures now and protects the plugin when `merge-policy` adds `reconcile-text`.

**Alternatives considered.** `license-checker-rseidelsohn` 5.0.1 brings 12 direct dependencies, including `@npmcli/arborist`, to do this job.

### R-27. Dependencies

**Decision.** The core packages have **no runtime dependencies**. The repository has three direct development dependencies, pinned exactly.

| Package | Version | Licence | Why it is needed |
|---|---|---|---|
| `typescript` | 7.0.2 | Apache-2.0 | The compiler, required by the fixed stack. Only the `tsc` command is used. Brings 20 optional platform packages (Apache-2.0), and npm installs the one for the current machine |
| `@types/node` | 24.19.2 | MIT | Types for tests and tools. Matches the Node 24 target. Brings `undici-types` 7.24.6 (MIT) |
| `@biomejs/biome` | 2.6.8 | MIT OR Apache-2.0 | Lint and format, required by the CI gate. Brings 10 optional platform packages (MIT OR Apache-2.0) |

**Rejected.** `tsx`, `vitest`, `fast-check`, `zod`, ESLint with typescript-eslint, oxlint and `license-checker-rseidelsohn`, for the reasons above. `reconcile-text` 0.14.3 (MIT) belongs to `merge-policy`.

**Rationale.** Each remaining package does something the platform cannot. None has an install script.

**Alternatives considered.** Pinning TypeScript 6.0.3 to keep the compiler's JavaScript API was rejected because no check needs that API.

---

## F. Interfaces

### R-28. The replaceable merge interface

**Decision.** `MergePolicy` in `protocol` has three methods: `merge(input)` returning merged bytes or `conflict`, `validate(input)` returning accepted or rejected with a reason, and `mergeability(path)` returning `mergeable` or `opaque`. The cores see only this interface and call it through effects. Its contract includes conformance rules that any implementation must pass.

**Rationale.** `reconcile-text` is pre-1.0 with a single author, so HANDOFF and QC-REVIEW require it to sit behind an interface. Because the server always re-validates, a faulty merge engine can only produce a conflict copy and can never commit corrupt content.

**Alternatives considered.** Passing a merge function directly would leave validation to each caller, and Principle VI requires every merge to be validated.

### R-29. Table H interfaces as contracts

**Decision.** Every Table H row maps to a named TypeScript interface with an owner, a double, and conformance tests. The conformance tests are exported so a later feature's real implementation must pass the same tests as the double. See [contracts/table-h-interfaces.md](./contracts/table-h-interfaces.md).

**Rationale.** Without shared conformance tests, a later implementation could differ from the double that all 388 scenarios were proven against.

**Alternatives considered.** Interface types alone would leave the behaviour undocumented except by example.

### R-30. Server request order

**Decision.** Every input that reads facts and may then commit runs through one first-in, first-out lane for the whole server: sequenced requests, owner actions, server-origin changes and timer work. Chunk transfers run beside it because they decide nothing. Every commit also carries `expect`, the revisions and head its decision read, and commits nothing if they have changed. On startup the order is: load state, run the storage check, assign a new epoch if needed or if the secret was replaced, finish pending plain-file changes, advance each vault's next sequence by a fresh gap, run the disk check, and only then accept requests. A start under a sync hold runs those steps when the hold ends.

**Rationale.** The server is single-host, epoch and sync hold are server-wide, and SQLite has one writer. Without one lane for every writer, an owner's Accept could commit a delete on facts read before an acknowledged edit (O13, FR-124). The startup order satisfies FR-082, FR-115 and the Storage and Recovery Rules.

**Alternatives considered.** One lane per vault would add concurrency with no requirement behind it. `server-storage-and-retention` can revisit this behind the same contract.

---

## G. Owner decisions O10 to O13

### R-31. What protects a restored server (O10)

**Decision.** A sync position is the triple (epoch, sequence, history check), and positions are unique. A sequence may be issued again only after a restore, and it then carries a different history check. Any position whose history check does not match is rejected, and the device runs a full reconcile with no deletes. The restart gap stays as a secondary measure, and no safety property depends on it.

**Rationale.** This is Principle III in constitution v2.0.0. The hash chain covers every field of every entry, so a position from a lost history cannot match the current one. SP-304 proves the case by scripting a sequence to be issued again.

**Alternatives considered.** Larger sequence numbers were rejected by the owner.

### R-32. Sync timing targets (O11)

**Decision.** There are two targets. With the live-update connection up, a change is applied on the device within **5,000 ms** of the server flushing it. The reference conditions are one-way latency of 250 ms, no loss, 20 ms per storage or local step, one entry within one chunk, and no other request waiting. With that connection down, the device starts a check within 5 minutes of active time, and that check, with its continuation pulls, delivers the change. The pull timer restarts when a pull is sent and fires after 270,000 ms, which leaves room for network time inside the 5 minutes.

**Rationale.** A worked path under the reference conditions takes about 1.5 seconds: hint, pull, page, download and apply. The 5,000 ms threshold turns the owner's "about 5 seconds" into an exact pass or fail, and leaves room for slower real networks. SP-299 and SP-300 test the two targets in simulated time.

**Alternatives considered.** Measuring over a real connection is not possible in this feature, so it is recorded as an obligation on the feature that delivers the real transport.

### R-33. Seed budget approval (O12)

**Decision.** Lowering the budget needs the owner's approval, obtained directly and recorded in `docs/ORCHESTRATION-LOG.md` as `seed-budget: <old> to <new> approved by the owner on <date>`. `repo-checks seed-budget` fails unless the change itself adds that exact line, so an old approval cannot be reused.

**Rationale.** The repository is not hosted yet, so platform review rules are not available.

**Alternatives considered.** `CODEOWNERS` with a required review needs a hosted repository, and the owner replaced that option.

### R-34. Stale delete over an acknowledged edit (O13)

**Decision.** INV-12 states that a delete never removes or supersedes an acknowledged edit it did not name as its base. SP-301 and SP-302 race a delete against an edit through an owner action and a server-origin change, in both orders. SP-303 plants the fault.

**Rationale.** INV-3 checks where a delete came from. INV-12 protects the edit directly, using the ghost ledger's record of acknowledgements.

**Alternatives considered.** Relying on INV-3 alone would leave this data-loss path without its own proof, which O13 requires.

## H. Device durability and restore evidence

### R-35. Applying a server change on a device

**Decision.** A device stages verified content, commits an intent with pending binding values, marks the intent `started`, writes atomically, and only then moves the pending values into the binding. If a write found `started` at restart meets bytes that match neither the old nor the new content, those bytes become a conflict copy and never an edit. The seen position is committed before a response changes anything else.

**Rationale.** Moving the base before the content arrives lets an unrelated user edit overwrite newer work. Treating a torn file as a user edit would spread it to every device. A seen position saved late would hide a restore from check 4b.

**Alternatives considered.** Relying on atomic writes alone was rejected, because a platform that tears a write would then corrupt notes silently.

### R-36. Recording restore evidence

**Decision.** `RestoreEvidencePort` both reads and records evidence. The server records the served state after each journal commit and before any send exposes it. After a detected restore it accepts the journal as the new baseline, guarded by `evidenceAcceptPending`.

**Rationale.** Without recording, the check has nothing to compare. Without acceptance, every later restart would report a restore and assign another epoch, which FR-078 forbids.

**Alternatives considered.** Comparing only values held in the database was rejected, because Principle III says restore detection must not depend on the database alone.

## I. Owner decisions O14 to O16

### R-37. Whole-vault restore and undo (O14)

**Decision.** A restore creates no deletes. One atomic commit writes a restore job and an undo point at the current head before any file changes. The job then decides one file at a time, using derived operation IDs so a crash cannot repeat a revision. An undo uses the same job, reverses content and path only for files the restore changed, keeps files that did not exist at the undo point, and saves any other current content as a conflict copy in the same commit as its replacement. The undo point is protected from retention until the owner deletes it.

**Rationale.** An undo point stored as a journal position needs no copy of the vault, because revisions already hold every past state. Running one file per lane input lets devices keep syncing during a long restore. `server-storage-and-retention` owns storage and protection, and `web-ui-foundation` owns the owner screens.

**Alternatives considered.** Copying the vault at restore time would cost storage and could fail partway. Holding the lane for a whole restore would stop sync on a large vault.

### R-38. Active time (O15)

**Decision.** Active time is time when Obsidian is running and not suspended by the operating system. The pull timer stops during suspension, and returning to the app starts a check immediately.

**Rationale.** iOS and Android suspend background apps, so a timer cannot run then. The immediate check closes that gap when the user comes back.

**Alternatives considered.** Pulling every 5 minutes at all times is not achievable on mobile without background services.

### R-39. The INV-7 exemption (O16)

**Decision.** INV-7 exempts a version only when the ghost ledger shows that the server has no durable copy, its only device copy was in the destroyed store, and the user had already, on that same device, saved a later version derived from it or explicitly deleted the file. A later save on another device does not count. The latest version on each device is tracked separately and is never exempt. The planted fault `lose-latest-on-recovery` proves the exemption cannot hide its loss.

**Rationale.** Constitution v3.0.0 allows only a superseded, unsent version to be lost. The ledger decides independently of the device under test.

**Alternatives considered.** A second copy of frozen versions was not chosen, because mobile storage cannot guarantee it.
