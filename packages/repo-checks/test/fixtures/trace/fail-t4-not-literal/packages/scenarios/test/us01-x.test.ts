import { scenario } from "../src/index.js";
const ID = "SP-001";
scenario(ID, "title", async () => {});
scenario("SP-001", "title", async (world) => {
  await world.act();
});
scenario(`SP-002`, "title", async () => {});
