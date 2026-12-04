# Contract: Repository Checks and CI

**Package**: `@obsidockd/repo-checks` (AGPL-3.0-only, private, no dependencies)

Each check is a subcommand of `packages/repo-checks/dist/src/cli.js`. Every check prints each violation with a file and a reason. Exit code 0 means pass, 1 means a violation was found, and 2 means the check itself could not run. A check that cannot run fails CI.

| Command | Purpose |
|---|---|
| `boundaries` | Licence direction, plugin-safe code, sans-I/O and determinism rules |
| `licences` | Licences of third-party packages the plugin would import |
| `trace --junit <file> [--slow-junit <file>] [--require-all]` | Every scenario has exactly one passing test |
| `dco --range <base>..<head>` | Every commit is signed off |
| `seed-budget --base <ref>` | The seed budget was not lowered without approval |

Every rule below has fixture tests: a passing fixture and at least one fixture that must fail.

## 1. `boundaries`

### Licence direction

| Rule | Statement |
|---|---|
| **B1** | Every workspace package declares `license` as exactly `MIT` or `AGPL-3.0-only` |
| **B2** | An MIT package names no AGPL package in `dependencies`, `devDependencies`, `peerDependencies` or `optionalDependencies`, directly or transitively |
| **B3** | No source file imports across package directories by relative path |
| **B4** | `protocol`, `device-core`, `server-core`, `server-store` and `server-app` never import a `/testing` entry point from production source. Only `sim-kernel`, `scenarios`, test projects and each package's own `src/testing/**` may use them |

### Plugin-safe code (MIT packages)

| Rule | Statement |
|---|---|
| **B5** | For `protocol` and `device-core`, the source `tsconfig.json` sets `"types": []` and a `lib` without `DOM` or `WebWorker`. A later MIT UI package may use `DOM`, and B8 and B13 still apply to it |
| **B6** | `tsc --listFilesOnly` on the source project lists only that package's files, allowed MIT workspace packages, third-party packages listed under that package's `dependencies`, and the TypeScript `lib.*.d.ts` files the configured `lib` selects. `@types/node` is forbidden |
| **B7** | Import specifiers are relative paths, allowed MIT workspace packages, or third-party packages listed under that package's `dependencies`. A third-party package listed only in `devDependencies` is forbidden in `src`. Node built-ins, `node:*`, `electron` and `@electron/*` are forbidden |
| **B8** | Forbidden identifiers: `process`, `Buffer`, `require`, `module`, `__dirname`, `__filename`, `global`, `globalThis`, `electron`, `window`, `self`, `eval`, `Function`, `Reflect`. Also forbidden: `.constructor` property access, and any `import(` whose argument is not a string literal |

A future plugin package is covered as soon as it declares `MIT`. `obsidian-plugin-client` adds the `obsidian` module to its own allowed imports.

### Sans-I/O and determinism (all core packages and `sim-kernel`)

| Rule | Statement |
|---|---|
| **B9** | Core packages (`protocol`, `device-core`, `server-core`) import no `node:*` module in `src` |
| **B10** | Forbidden in core and kernel source: `Date`, `Math.random`, `performance`, `setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`, `fetch`, `crypto`, `WeakRef`, `FinalizationRegistry`, `localeCompare`, `Intl`, `normalize`, `toLocaleString`, `toLocaleLowerCase`, `toLocaleUpperCase` |
| **B11** | `Number(`, `parseInt(` and `parseFloat(` are forbidden in core source except in `protocol/src/codec/numbers.ts` |
| **B12** | `@ts-ignore`, `@ts-nocheck` and `declare global` are forbidden in core source. Every `declare` of a value is forbidden in MIT source |
| **B13** | The same scanner also runs on each MIT package's emitted `dist/src/**/*.js` |
| **B14** | Triple-slash directives are forbidden in MIT source |

Two kernel exceptions are allowed. `sim-kernel/src/cli.ts` and its worker entry may use `node:` modules, because they read files and start worker threads. `sim-kernel/src/ambient-guard.ts` may name the forbidden globals, because it replaces them with functions that throw during a run.

**The scanner.** Rules B7, B8, B10, B11 and B12 use a small tokenizer that skips comments, strings and template text. A word in a comment cannot fail the check, and aliasing through a string cannot hide a real use.

## 2. `licences`

**Scope.** Every workspace package declaring `MIT`, and every third-party package reached through its `dependencies`, `optionalDependencies` and `peerDependencies`, transitively through `package-lock.json`. Workspace packages are scanned for WASM. A package that is in scope but not installed is fetched by its lockfile integrity hash and scanned, or the check fails.

**Allow-list.** Exactly `MIT`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `Apache-2.0`, `0BSD` and `Unlicense`.

| Licence field | Result |
|---|---|
| An allowed identifier | Pass |
| `A OR B` | Pass if at least one side passes |
| `A AND B` | Pass only if both sides pass |
| GPL, AGPL, LGPL, MPL or any copyleft identifier | **Fail** |
| Any other identifier, including `CC-BY-4.0` and `BlueOak-1.0.0` | **Fail** |
| `WITH` exception | **Fail** |
| Missing, empty, `UNLICENSED`, `SEE LICENSE IN ...` | **Fail** |
| Lockfile value differs from the installed package's `package.json` | **Fail** |

**WASM.** A file needs a manifest entry if it begins with `00 61 73 6D`, contains `AGFzbQ` or any other alignment of those bytes in base64, contains the module header as hex, escapes or a numeric array, or names the identifier `WebAssembly`. Each occurrence needs an entry in `licences/wasm-manifest.json` with the package, file, SHA-256 of the file, source repository and exact source revision, and the licence of **every** statically linked component. Each licence must pass the allow-list. A changed hash fails until the entry is reviewed again.

A package that needs an exception requires the owner's approval, recorded in `docs/ORCHESTRATION-LOG.md`, and a change to this check. No exception mechanism exists in this feature.

## 3. `trace`

**Source of truth.** `specs/001-sync-protocol/spec.md`, using the pattern `^- \*\*SP-(\d{3})\*\*`. Other features will add their own spec files to the configuration.

| Rule | Statement |
|---|---|
| **T1** | Every scenario in the spec has a `scenario('SP-NNN', ...)` declaration in `packages/scenarios/test/`, or in `packages/scenarios/test-slow/` for a scenario too slow for the scenario suite |
| **T2** | Every declaration names a scenario that exists in the spec |
| **T3** | Each ID is declared exactly once |
| **T4** | The ID is a string literal, so the check can read it without running the code |
| **T5** | Scenario files do not import `node:test`, and do not use `skip`, `todo` or `only` |
| **T6** | The JUnit report has exactly one test case named `SP-NNN: ...` for each ID. `--junit` takes several reports, comma-separated, read as one. The slow scenarios' report (`--slow-junit`) is read with them when it exists; see below |
| **T7** | Each of those test cases passed, and none was skipped |
| **T8** | The `scenario()` helper fails a test that made no `world.expect` assertion, and fails a test that ran no `world` action before its first assertion, except the report-backed SP-212 and SP-220 |
| **T9** | The `scenario()` helper fails a test whose kernel run ended with any invariant violation the test did not declare through `world.expect.violation(invariant)`, whether or not the test inspected the result. It also fails a test whose declared violation did not occur |

A scenario with separate parts runs each part through `world.part(name, fn)`, and rules T8 and T9 apply to each part on its own.

The check prints the counts: `388 in spec, 388 declared, 388 passed`.

The tests of the `scenario()` helper itself live in `packages/scenarios/test-helper/`, outside the directory this check scans.

**Scenario files.**

| File in `packages/scenarios/test/` | Scenarios |
|---|---|
| `us01-push-and-ack.test.ts` | SP-001 to SP-040 |
| `us02-pull.test.ts` | SP-041 to SP-060 |
| `us03-concurrent-changes.test.ts` | SP-061 to SP-091 |
| `us04-moves.test.ts` | SP-092 to SP-115 |
| `us05-recovered-devices.test.ts` | SP-116 to SP-151 |
| `us06-restored-server.test.ts` | SP-152 to SP-172 |
| `us07-versions.test.ts` | SP-173 to SP-183 |
| `us08-transfer-and-hints.test.ts` | SP-184 to SP-197 |
| `us09-device-reporting.test.ts` | SP-198 to SP-207 |
| `us10-simulation.test.ts` | SP-208 to SP-221 |
| `us11-independent-review.test.ts` | SP-222 to SP-388 |

**Slow scenarios (2026-11-23).** A scenario too slow for the suite lives in `packages/scenarios/test-slow/`, runs with `npm run test:scenarios:slow` and reports in `packages/scenarios/dist/junit-slow.xml`: `us02-first-sync-200k.test.ts` holds SP-059, a first sync of 200,000 files. The check scans that directory for declarations too (T1 to T5). For results:

- When `--slow-junit` names a report that exists, it is read with the suite's reports, and T6 and T7 apply to every scenario.
- When the slow report is absent, a scenario declared only in `test-slow/` counts as declared and not run: it is no violation, and the counts line ends with how many were not run and which, for example `trace: 388 in spec, 388 declared, 387 passed, 1 not run (slow, no report: SP-059)`. The command exits 0 if nothing else fails.
- With `--require-all`, the slow report must exist (the check cannot run without it, exit 2) and every scenario must pass, so the line reads `trace: 388 in spec, 388 declared, 388 passed`.

## 4. `dco`

The check reads commits with `git log`, and never changes the repository.

| Rule | Statement |
|---|---|
| **D1** | Every commit in the range, including merge commits, has a `Signed-off-by: Name <email>` trailer |
| **D2** | One trailer's email matches the commit's author email, ignoring case, and its name matches the author's name |
| **D3** | A commit with no valid trailer fails, and the output names its hash and how to fix it |

Merge commits must be signed off too, so the hosting platform's default merge button, which creates an unsigned merge commit, must stay disabled.

**Range in CI.**

| Event | Range |
|---|---|
| Pull request | `base.sha..head.sha` |
| Push to an existing branch | `before..after`. If `before` is absent or not an ancestor of `after`, as after a force-push, every commit not on the default branch |
| First push of a branch | Every commit not on the default branch |
| Push to the default branch with no earlier commit | Every commit |

## 5. `seed-budget`

| Rule | Statement |
|---|---|
| **S1** | `seed-budget.json` exists, and `seeds` is a positive integer |
| **S2** | If `seeds` is lower than at the base ref, the diff between base and head must add the exact line `seed-budget: <old> to <new> approved by the owner on <date>` to `docs/ORCHESTRATION-LOG.md`. A line already present at the base ref does not count |
| **S3** | If the base ref has no `seed-budget.json`, `seeds` must be at least 1,000 (FR-113) |
| **S4** | In CI, the base ref is the start of the range in the `dco` table. Locally, `npm run check` uses `main` |

Until the repository is hosted, the owner's approval is obtained by asking the owner directly, and it is then recorded in the log (O12). The check proves that a matching approval is recorded, and the owner's review of the log is what makes that record true.

## 6. CI workflow

`.github/workflows/ci.yml` runs on every push and pull request. Top-level permissions are `contents: read`. Checkouts set `persist-credentials: false`. Installs use `npm ci`.

The table shows the finished workflow. The `scenario` job joins after the first story's checkpoint, and runs without `repo-checks trace` until every scenario is declared. The `simulation` job joins once the kernel can run seeds, and uses `sim run --partial` and a filtered `sim matrix` until the proof phase removes both. A feature branch merges into `main` only after every job in the finished workflow passes.

| Job | Node | Steps | Timeout |
|---|---|---|---|
| `dco` | 24.22.3 | Full-history checkout, `tsc -b`, `repo-checks dco` | 5 min |
| `lint` | 24.22.3 | Full-history checkout, `tsc -b`, `biome ci`, `boundaries`, `licences`, `seed-budget` | 10 min |
| `typecheck` | 24.22.3 | `tsc -b` | 10 min |
| `unit` | 24.19.0, 24.22.3, 26.13.1 | `tsc -b`, unit tests | 10 min |
| `simulation` | 24.22.3 | `tsc -b`, `sim run`, `sim matrix`, `sim golden --check`. Uploads `sim-report.json`, and `sim-failures/` on failure | 30 min |
| `planted` | 24.22.3 | `tsc -b`, `sim planted` | 30 min |
| `scenario` | 24.19.0, 24.22.3, 26.13.1 | Depends on `simulation`. `tsc -b`, downloads `sim-report.json` for SP-212 and SP-220, scenario tests with JUnit output, `repo-checks trace`, which counts a slow scenario as not run | 15 min |
| `scenario-slow` | 24.22.3 | Its own job. `tsc -b`, the slow scenarios with JUnit output. Uploads `junit-slow.xml` | 360 min |
| `golden` | 24.19.0, 26.13.1 | `tsc -b`, `sim golden --check` | 10 min |

**Pinned actions.**

| Action | Version | Commit | Licence |
|---|---|---|---|
| `actions/checkout` | v7.0.1 | `3d3c42e5aac5ba805825da76410c181273ba90b1` | MIT |
| `actions/setup-node` | v7.1.0 | `949feb2413d6458794dcd2491c4babbbce0c15c1` | MIT |
| `actions/upload-artifact` | v7.0.2 | `cf430e030ddbb5b0abf93d22962f4752f3646cd9` | MIT |

## 7. npm scripts at the repository root

| Script | Runs |
|---|---|
| `npm run build` | `tsc -b` |
| `npm run lint` | `biome ci .` and `repo-checks boundaries`, `licences` |
| `npm run typecheck` | `tsc -b` |
| `npm run test:unit` | `node --enable-source-maps --test` on each package's `dist/test` except `scenarios`, plus `packages/scenarios/dist/test-helper` |
| `npm run test:scenarios` | Scenario tests with JUnit output, then `repo-checks trace` over that report, and over the slow scenarios' report too if it exists; it does not need the slow report |
| `npm run test:scenarios:slow` | The scenarios in `packages/scenarios/test-slow/`, with JUnit output to `junit-slow.xml` |
| `npm run sim` | `sim run` |
| `npm run sim:matrix` | `sim matrix` |
| `npm run sim:planted` | `sim planted` |
| `npm run sim:replay` | `sim replay` |
| `npm run check` | Build, lint, `repo-checks seed-budget --base main`, `repo-checks dco --range main..HEAD`, unit tests, `sim`, `sim:matrix`, `sim:planted`, then scenarios, because SP-212 and SP-220 read the simulation report. It does not run the slow scenarios |
| `npm run check:full` | `check`, then `test:scenarios:slow`, then `repo-checks trace` over both reports with `--require-all` |
