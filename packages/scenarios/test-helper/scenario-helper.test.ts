import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertScenarioId,
  REPORT_BACKED_SCENARIOS,
  type RunScenarioOptions,
  runScenario as runFromBaseline,
  type ScenarioBody,
  ScenarioFailure,
  type ScenarioId,
  type ScenarioProblemCode,
} from "#src/scenario.js";
import { lyingServer, pushingDevice } from "./lying-machines.js";
import { offersRefusedDevice } from "./unsynced-device.js";

const ID = "SP-901";
const PATH = "notes/a.md";
const UNSYNCED = "content no machine synced";

/**
 * These tests judge the helper's own rules, so they run in an empty world, where nothing but the
 * body changes the run and every reconcile offer is refused, so a file a device holds when it
 * reconciles is never synced. Every world a real scenario gets starts from the spec's baseline
 * instead, which the last tests here check.
 */
const EMPTY: RunScenarioOptions = {
  world: { baseline: false, deviceMachine: offersRefusedDevice },
};

function runScenario(id: string, body: ScenarioBody, options: RunScenarioOptions = EMPTY) {
  return runFromBaseline(id, body, options);
}

/** Runs a body that must fail, and returns the rules it broke as `[part, code]` pairs. */
function failureOf(
  body: ScenarioBody,
  id = ID,
  options: RunScenarioOptions = EMPTY,
): ScenarioFailure {
  try {
    runScenario(id, body, options);
  } catch (error) {
    assert.ok(error instanceof ScenarioFailure, `expected a rule failure, got ${String(error)}`);
    return error;
  }
  return assert.fail("the scenario passed, and it must not");
}

function problemsOf(body: ScenarioBody, id = ID): readonly ScenarioProblemCode[] {
  return [...new Set(failureOf(body, id).problems.map((problem) => problem.code))];
}

/** The `[part, code]` pairs a body's failure names, each once. */
function partProblemsOf(body: ScenarioBody): readonly (readonly [string | null, string])[] {
  const pairs = new Map<string, readonly [string | null, string]>();
  for (const { part, code } of failureOf(body).problems) pairs.set(`${part}/${code}`, [part, code]);
  return [...pairs.values()];
}

const clean: ScenarioBody = (world) => {
  world.settle();
  world.expect.head().toBe(0n);
};

// Rule T8: an assertion must be made, after an action.

test("a scenario that acts and asserts passes", () => {
  const report = runScenario(ID, clean);
  assert.equal(report.result?.status, "passed");
});

test("T8: a scenario with no world.expect assertion fails", () => {
  assert.deepEqual(
    problemsOf((world) => world.settle()),
    ["no-assertion"],
  );
});

test("T8: an empty scenario fails", () => {
  assert.deepEqual(
    problemsOf(() => {}),
    ["no-assertion"],
  );
});

test("T8: declaring a violation is not an assertion", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.expect.violation("INV-7");
      world.deviceA.edit(PATH, UNSYNCED);
      world.deviceA.evict(PATH);
    }),
    ["no-assertion"],
  );
});

test("T8: an expectation never finished with a matcher is not an assertion", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.settle();
      world.expect.head();
    }),
    ["no-assertion", "unfinished-assertion"],
  );
});

test("T8: an unfinished expectation fails even beside a finished one", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.settle();
      world.expect.head().toBe(0n);
      world.expect.journal();
    }),
    ["unfinished-assertion"],
  );
});

test("T8: an assertion before any world action fails", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.expect.head().toBe(0n);
      world.settle();
    }),
    ["assertion-before-action"],
  );
});

test("T8: only an earlier action satisfies the rule, whatever comes later", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.expect.journal().toHaveLength(0);
      world.settle();
      world.expect.head().toBe(0n);
    }),
    ["assertion-before-action"],
  );
});

for (const id of REPORT_BACKED_SCENARIOS) {
  test(`T8: report-backed ${id} may assert before any world action`, () => {
    const report = runScenario(id, (world) => {
      world.expect.head().toBe(0n);
    });
    assert.equal(report.result?.status, "passed");
  });

  test(`T8: report-backed ${id} still needs an assertion`, () => {
    assert.deepEqual(
      problemsOf(() => {}, id),
      ["no-assertion"],
    );
  });
}

test("T8: the exemption covers exactly SP-212 and SP-220", () => {
  assert.deepEqual([...REPORT_BACKED_SCENARIOS], ["SP-212", "SP-220"]);
});

// Rule T9: every violation is declared, and every declared violation occurs.

test("T9: an undeclared violation fails, though the body never looked at the result", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.deviceA.edit(PATH, UNSYNCED);
      world.expect.deviceFile("A", PATH).toHold(UNSYNCED);
    }),
    ["undeclared-violation"],
  );
});

test("T9: an undeclared mid-run violation fails, and the failure names the invariant", () => {
  const failure = failureOf((world) => {
    world.deviceA.edit(PATH, UNSYNCED);
    world.deviceA.evict(PATH);
    world.expect.deviceFile("A", PATH).toBeAbsent();
  });
  assert.deepEqual(
    new Set(failure.problems.map((problem) => problem.code)),
    new Set(["undeclared-violation"]),
  );
  assert.match(failure.message, /INV-7/);
});

test("T9: a declared violation that does not occur fails", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.expect.violation("INV-3");
      world.settle();
      world.expect.head().toBe(0n);
    }),
    ["declared-violation-missing"],
  );
});

test("T9: a declared violation that occurs passes", () => {
  const report = runScenario(ID, (world) => {
    world.expect.violation("INV-7");
    world.deviceA.edit(PATH, UNSYNCED);
    world.deviceA.evict(PATH);
    world.expect.deviceFile("A", PATH).toBeAbsent();
  });
  assert.deepEqual(
    report.result?.violations.map((violation) => violation.invariant),
    ["INV-7"],
  );
});

test("T9: a violation only quiescence can show still counts as occurring", () => {
  const report = runScenario(ID, (world) => {
    world.expect.violation("INV-1");
    world.expect.violation("INV-7");
    world.deviceA.edit(PATH, UNSYNCED);
    world.expect.deviceFile("A", PATH).toHold(UNSYNCED);
  });
  const kinds = report.result?.violations.map((violation) => violation.invariant);
  assert.deepEqual(kinds, ["INV-1", "INV-7"]);
});

test("T9: declaring one violation does not excuse a different one", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.expect.violation("INV-3");
      world.deviceA.edit(PATH, UNSYNCED);
      world.deviceA.evict(PATH);
      world.expect.deviceFile("A", PATH).toBeAbsent();
    }),
    ["undeclared-violation", "declared-violation-missing"],
  );
});

test("a run stops at the declared violation, so later actions change nothing", () => {
  const report = runScenario(ID, (world) => {
    world.expect.violation("INV-7");
    world.deviceA.edit(PATH, UNSYNCED);
    world.deviceA.evict(PATH);
    world.deviceA.create("notes/later.md", "after the stop");
    world.settle();
    world.expect.deviceFile("A", "notes/later.md").toBeAbsent();
  });
  assert.equal(report.result?.status, "failed");
});

test("heal and settle run after the body, so a crashed node is restarted", () => {
  const report = runScenario(ID, (world) => {
    world.server.crash();
    world.expect.nodeDown("server");
  });
  assert.equal(report.result?.status, "passed");
});

// Everything else the helper refuses.

test("an armed crash that never fired fails the scenario", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.server.crashAt("S2-content-stored");
      world.settle();
      world.expect.head().toBe(0n);
    }),
    ["unfired-script"],
  );
});

test("a scripted network fault that never fired fails the scenario", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.network.fault({ kind: "push" }, { kind: "drop" });
      world.settle();
      world.expect.head().toBe(0n);
    }),
    ["unfired-script"],
  );
});

test("a false assertion fails with its own message", () => {
  assert.throws(
    () =>
      runScenario(ID, (world) => {
        world.settle();
        world.expect.head().toBe(101n);
      }),
    /expected the journal head to be 101, found 0/,
  );
});

test("an error in the body surfaces as itself", () => {
  assert.throws(
    () =>
      runScenario(ID, () => {
        throw new TypeError("boom");
      }),
    /boom/,
  );
});

test("an asynchronous body fails", () => {
  assert.deepEqual(
    problemsOf(((world) => {
      world.settle();
      world.expect.head().toBe(0n);
      return Promise.resolve();
    }) as ScenarioBody),
    ["async-body"],
  );
});

test("a server that lies about committing is caught by the invariants", () => {
  const failure = failureOf(
    (world) => {
      world.settle();
      world.expect.acknowledged("O1");
    },
    ID,
    {
      world: {
        baseline: false,
        devices: ["A"],
        deviceMachine: pushingDevice,
        serverMachine: lyingServer,
      },
    },
  );
  assert.ok(failure.problems.length > 0);
  assert.ok(failure.problems.every((problem) => problem.code === "undeclared-violation"));
  assert.match(failure.message, /INV-2/);
});

// world.part.

test("parts run in fresh worlds and a scenario of clean parts passes", () => {
  const report = runScenario(ID, (world) => {
    world.part("first", (part) => {
      part.expect.violation("INV-7");
      part.deviceA.create(PATH, "from the first part");
      part.deviceA.evict(PATH);
      part.expect.deviceFile("A", PATH).toBeAbsent();
    });
    world.part("second", (part) => {
      part.settle();
      part.expect.deviceFile("A", PATH).toBeAbsent();
      part.expect.journal().toHaveLength(0);
    });
  });
  assert.deepEqual(
    report.parts.map((part) => part.name),
    ["first", "second"],
  );
  assert.equal(report.result, null);
  assert.deepEqual(
    report.parts.map((part) => part.result.status),
    ["failed", "passed"],
    "the first part's declared violation stays in the first part",
  );
});

test("each part is judged alone, and a broken part fails the scenario by name", () => {
  assert.deepEqual(
    partProblemsOf((world) => {
      world.part("clean", clean);
      world.part("silent", (part) => part.settle());
    }),
    [["silent", "no-assertion"]],
  );
});

test("a violation in one part does not excuse or stain the next", () => {
  assert.deepEqual(
    partProblemsOf((world) => {
      world.part("declares", (part) => {
        part.expect.violation("INV-7");
        part.deviceA.edit(PATH, UNSYNCED);
        part.deviceA.evict(PATH);
        part.expect.deviceFile("A", PATH).toBeAbsent();
      });
      world.part("violates undeclared", (part) => {
        part.deviceA.edit(PATH, UNSYNCED);
        part.expect.deviceFile("A", PATH).toHold(UNSYNCED);
      });
      world.part("clean", clean);
    }),
    [["violates undeclared", "undeclared-violation"]],
  );
});

test("a declared violation in one part is not declared for the next", () => {
  assert.deepEqual(
    partProblemsOf((world) => {
      world.part("declares", (part) => {
        part.expect.violation("INV-7");
        part.deviceA.edit(PATH, UNSYNCED);
        part.deviceA.evict(PATH);
        part.expect.deviceFile("A", PATH).toBeAbsent();
      });
      world.part("declares nothing", (part) => {
        part.deviceB.edit(PATH, UNSYNCED);
        part.expect.deviceFile("B", PATH).toHold(UNSYNCED);
      });
    }),
    [["declares nothing", "undeclared-violation"]],
  );
});

test("a declared violation that one part misses fails that part alone", () => {
  assert.deepEqual(
    partProblemsOf((world) => {
      world.part("clean", clean);
      world.part("misses it", (part) => {
        part.expect.violation("INV-3");
        part.settle();
        part.expect.head().toBe(0n);
      });
    }),
    [["misses it", "declared-violation-missing"]],
  );
});

test("rule T8 applies to each part on its own", () => {
  assert.deepEqual(
    partProblemsOf((world) => {
      world.part("asserts first", (part) => {
        part.expect.head().toBe(0n);
        part.settle();
      });
      world.part("clean", clean);
    }),
    [["asserts first", "assertion-before-action"]],
  );
});

test("a failed assertion in a part fails that part and the other parts still run", () => {
  let laterRan = false;
  assert.deepEqual(
    partProblemsOf((world) => {
      world.part("wrong", (part) => {
        part.settle();
        part.expect.head().toBe(101n);
      });
      world.part("later", (part) => {
        laterRan = true;
        part.settle();
        part.expect.head().toBe(0n);
      });
    }),
    [["wrong", "part-failed"]],
  );
  assert.equal(laterRan, true);
});

test("a scenario with parts may not also act in the outer world", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.settle();
      world.part("clean", clean);
    }),
    ["part-misuse"],
  );
});

test("a scenario with parts may not assert in the outer world", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.part("clean", clean);
      world.expect.head().toBe(0n);
    }),
    ["part-misuse"],
  );
});

test("two parts may not share a name", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.part("same", clean);
      world.part("same", clean);
    }),
    ["part-misuse"],
  );
});

test("a part cannot contain another part", () => {
  assert.deepEqual(
    problemsOf((world) => {
      world.part("outer", (part) => {
        part.part("inner", clean);
      });
    }),
    ["part-failed"],
  );
});

// The ID.

test("only a literal scenario ID type-checks", () => {
  const dynamic = String("SP-001");
  // @ts-expect-error a plain string is not a literal scenario ID (rule T4).
  const rejected: ScenarioId = dynamic;
  assert.equal(rejected, "SP-001");
});

test("a scenario ID must have the form SP-NNN", () => {
  for (const id of ["SP-1", "SP-0001", "sp-001", "SP-00a", "", "SP-001 "]) {
    assert.throws(() => assertScenarioId(id), /not a scenario ID/, id);
    assert.throws(() => runScenario(id, clean), /not a scenario ID/, id);
  }
  assert.doesNotThrow(() => assertScenarioId("SP-388"));
});

// The real test runner sees what the helper decides.

test("scenario() registers tests that the real runner passes and fails", () => {
  const fixture = fileURLToPath(new URL("./fixtures/declared-scenarios.js", import.meta.url));
  // The test runner refuses to start inside one of its own test processes unless this is cleared.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const child = spawnSync(process.execPath, ["--test", "--test-reporter=tap", fixture], {
    env,
    encoding: "utf8",
  });
  assert.equal(child.status, 1, "a run with failing scenarios exits with failure");
  const outcomes = new Map<string, string>();
  for (const line of child.stdout.split("\n")) {
    const match = /^(not ok|ok) \d+ - (SP-\d{3}: .*)$/.exec(line.trim());
    if (match !== null) {
      outcomes.set(match[2] as string, match[1] === "ok" ? "passed" : "failed");
    }
  }
  assert.deepEqual(Object.fromEntries(outcomes), {
    "SP-901: must fail: no world.expect assertion": "failed",
    "SP-902: must fail: assertion before any world action": "failed",
    "SP-903: must fail: the run ends with an undeclared violation": "failed",
    "SP-904: must fail: a declared violation does not occur": "failed",
    "SP-905: must fail: a world.expect assertion is false": "failed",
    "SP-906: must fail: one part breaks a rule": "failed",
    "SP-907: must pass: an action, then a true assertion": "passed",
    "SP-908: must pass: a declared violation occurs": "passed",
    "SP-909: must pass: every part is clean": "passed",
    "SP-212: must pass: a report-backed scenario may assert first": "passed",
  });
});

test("m-5: a failed assertion the body caught still fails the scenario", () => {
  const failure = failureOf((world) => {
    world.settle();
    try {
      world.expect.head().toBe(999n);
    } catch {
      // A body that swallows the failure must not pass because of it.
    }
    world.expect.head().toBe(0n);
  });
  assert.deepEqual(
    failure.problems.map((problem) => problem.code),
    ["failed-assertion"],
  );
  assert.match(failure.message, /journal head to be 999/);
});

test("T084: every world a scenario gets starts from the spec's baseline", () => {
  const report = runFromBaseline(ID, (world) => {
    world.settle();
    world.expect.head().toBe(100n);
    world.expect.journal().toHaveLength(1);
    world.expect.cursor("A").toBe(100n);
    world.expect.cursor("B").toBe(100n);
    world.expect.deviceFile("B", PATH).toHold("content one");
  });
  assert.equal(report.result?.status, "passed");
});

test("T084: each part of a scenario starts from its own baseline", () => {
  const report = runFromBaseline(ID, (world) => {
    world.part("edits", (part) => {
      part.deviceA.edit(PATH, "content two");
      part.settle();
      part.expect.head().toBe(101n);
    });
    world.part("fresh", (part) => {
      part.settle();
      part.expect.head().toBe(100n);
      part.expect.deviceFile("A", PATH).toHold("content one");
    });
  });
  assert.deepEqual(
    report.parts.map((part) => part.result.status),
    ["passed", "passed"],
  );
});

test("m-5: a scenario whose assertions all hold is not failed by the record", () => {
  runScenario(ID, (world) => {
    world.settle();
    world.expect.head().toBe(0n);
  });
});
