/**
 * Scenarios declared through the real `scenario()` helper, for a test that runs this file with the
 * real test runner. The file name does not end in `.test.js`, so the unit test run does not pick it
 * up by itself. Each title says what the runner must report.
 *
 * Every world starts from the spec's baseline: head 100, one journal entry, F at `notes/a.md`.
 */
import { scenario } from "#src/scenario.js";

const PATH = "notes/a.md";

scenario("SP-901", "must fail: no world.expect assertion", (world) => {
  world.settle();
});

scenario("SP-902", "must fail: assertion before any world action", (world) => {
  world.expect.head().toBe(100n);
});

scenario("SP-903", "must fail: the run ends with an undeclared violation", (world) => {
  world.deviceA.edit(PATH, "content the device loses");
  world.deviceA.evict(PATH);
  world.expect.deviceFile("A", PATH).toBeAbsent();
});

scenario("SP-904", "must fail: a declared violation does not occur", (world) => {
  world.expect.violation("INV-3");
  world.settle();
  world.expect.head().toBe(100n);
});

scenario("SP-905", "must fail: a world.expect assertion is false", (world) => {
  world.settle();
  world.expect.head().toBe(999n);
});

scenario("SP-906", "must fail: one part breaks a rule", (world) => {
  world.part("clean", (part) => {
    part.settle();
    part.expect.head().toBe(100n);
  });
  world.part("no assertion", (part) => {
    part.settle();
  });
});

scenario("SP-907", "must pass: an action, then a true assertion", (world) => {
  world.settle();
  world.expect.head().toBe(100n);
});

scenario("SP-908", "must pass: a declared violation occurs", (world) => {
  world.expect.violation("INV-7");
  world.deviceA.edit(PATH, "content the device loses");
  world.deviceA.evict(PATH);
  world.expect.deviceFile("A", PATH).toBeAbsent();
});

scenario("SP-909", "must pass: every part is clean", (world) => {
  world.part("first", (part) => {
    part.settle();
    part.expect.head().toBe(100n);
  });
  world.part("second", (part) => {
    part.settle();
    part.expect.journal().toHaveLength(1);
  });
});

scenario("SP-212", "must pass: a report-backed scenario may assert first", (world) => {
  world.expect.head().toBe(100n);
});
