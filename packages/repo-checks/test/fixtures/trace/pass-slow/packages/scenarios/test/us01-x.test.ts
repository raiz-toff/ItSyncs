import { scenario } from "../src/index.js";
// We never skip, todo or only a scenario, and node:test is not imported.
const note = "only one skip";
scenario("SP-001", "title", async (world) => {
  await world.act();
});
scenario("SP-002", "title", async (world) => {
  await world.act();
});
