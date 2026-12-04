# Quickstart: Validate the Sync Protocol

**Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

This guide shows how to prove feature 001 works once it is implemented. No server or plugin is needed, because everything runs in memory.

## Prerequisites

| Requirement | Version | Check |
|---|---|---|
| Node | 24.19.0 or later on the 24 line, or 26.13.1 or later on the 26 line | `node --version` |
| npm | 11.16.0 or later | `npm --version` |
| Git | Any recent version | `git --version` |

Node's built-in TypeScript support is not needed. The project compiles to JavaScript first, so distribution builds of Node work.

## Set up

```bash
npm ci
npm run build
```

**Expected:** both finish with exit code 0, and each package has a `dist/` folder. `npm ci` runs no install scripts.

## Run everything

```bash
npm run check
```

**Expected:** exit code 0. This runs every validation below, with the simulation before the scenarios, because SP-212 and SP-220 read the simulation report.

## Validation scenarios

### 1. Types and lint

```bash
npm run typecheck
npm run lint
```

**Expected:** no errors. `lint` includes the licence-direction, plugin-safety and dependency-licence checks.

### 2. Unit and conformance tests

```bash
npm run test:unit
```

**Expected:** all tests pass, including every decision table row, Table R's check order, number handling above 2^53, and the conformance kit for every double.

### 3. All 388 scenarios

Run `npm run sim` first, because SP-212 and SP-220 read its report.

```bash
npm run test:scenarios
```

**Expected:** every scenario passes, and the trace check ends with:

```text
trace: 388 in spec, 388 declared, 388 passed
```

To run one user story after building:

```bash
node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js
```

### 4. Simulation

```bash
npm run sim
```

**Expected:** a summary showing 1,000 seeds run, 0 violations across all 12 invariants, every regression seed and schedule passing, and the coverage floor met. Expect about 10 minutes on 4 cores. Run this before the scenarios, because SP-212 and SP-220 read its report.

### 5. Crash-point matrix

```bash
npm run sim:matrix
```

**Expected:** every named crash point is reached, each edit produces exactly one revision, and no edit is lost or duplicated (SC-003).

### 6. Planted faults

```bash
npm run sim:planted
```

**Expected:** each planted fault fails exactly the invariant it targets, reports its seed and replays. A correct run reports:

```text
planted: 16 of 16 detected, 12 of 12 invariants covered
```

### 7. Replay a seed

```bash
npm run sim:replay -- --seed 42 --profile mixed --trace /tmp/seed-42.jsonl
npm run sim:replay -- --seed 42 --profile mixed --trace /tmp/seed-42-again.jsonl
cmp /tmp/seed-42.jsonl /tmp/seed-42-again.jsonl
```

**Expected:** both runs report the same trace digest, and `cmp` prints nothing (SP-209).

### 8. Seed budget cannot be reduced

```bash
node packages/sim-kernel/dist/src/cli.js run --seeds 10
```

**Expected:** a non-zero exit code and a message that 10 is below the recorded budget of 1,000 (SP-220).

### 9. Boundaries reject violations

Each check has fixtures that must fail, and those run as part of `npm run test:unit`. To see one by hand, temporarily add this line to a file in `packages/device-core/src/`:

```ts
import { readFileSync } from "node:fs";
```

Run `npm run lint`.

**Expected:** a failure naming the file and the forbidden import. Remove the line afterwards.

### 10. Sign-off check

```bash
node packages/repo-checks/dist/src/cli.js dco --range main..HEAD
```

**Expected:** exit code 0 when every commit has a matching `Signed-off-by` trailer. Otherwise it names each commit that lacks one.

## What success looks like

| Success criterion | Validated by |
|---|---|
| SC-001: all scenarios pass, each named with its ID | Validation 3 |
| SC-002: zero invariant violations across the seed budget | Validation 4 |
| SC-003: exactly one revision per edit at every crash point | Validation 5 |
| SC-004: all planted faults detected and replayable | Validation 6 |
| SC-005: restored server keeps device content, creates no deletes | Scenarios SP-160 to SP-168 and the `restore` profile |
| SC-006: interrupted first sync resends at most one chunk, page or folder move | Scenarios SP-043, SP-055, SP-144, SP-184 |
| SC-007: a change is applied within 5,000 ms with the live-update connection up, in simulated time | Scenario SP-299 |
| SC-008: owner can read device state, and behind devices are flagged | Scenarios SP-198 to SP-203 |
| SC-009: previous and current versions converge | Scenarios SP-177 to SP-179 and the `mixed-version` profile |
| SC-010: with that connection down, a check starts within 5 minutes and delivers the change, in simulated time | Scenarios SP-300, SP-314, SP-327 and SP-328 |

## If something fails

| Symptom | What to do |
|---|---|
| `npm ci` refuses the Node version | Use a version in the Prerequisites table |
| A simulation seed fails | Run the replay command printed in the output, fix the cause, and add the seed to `packages/sim-kernel/regressions/seeds.json` in the same change |
| Trace check reports a missing scenario | Add a `scenario('SP-NNN', ...)` test in the matching file in `packages/scenarios/test/` |
| Golden digests differ between Node versions | Look for a non-deterministic operation, such as an ICU-dependent call. Do not update the digests until the cause is known |
| The DCO check fails | Add the sign-off with `git commit --amend --signoff` for the latest commit, or rebase with `--signoff` for several |
