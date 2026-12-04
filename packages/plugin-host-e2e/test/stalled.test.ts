/**
 * A device that would say "syncing" for good, with the real device machine.
 *
 * The storm of seed 8 leaves one after its tenth kill, with every place holding the same files. The
 * desk's user renamed a folder and then a file in it. The server refused the folder's move for that
 * file (`path-collision`) and answered the file's own move `move-stale`, so the machine put the file
 * back where the server has it and marked it to take the server's current revision. The refused
 * folder move stays in the queue with its blocked item, at a path where no file stands any more, and
 * holds that fetch back for good (`canFetch`), while the status counts the fetch as work in progress
 * (`workInProgress`): "syncing", with no next action, after any number of starts.
 *
 * That is the machine's to put right. Until it is, the host sees that nothing is under way and says
 * so, and the user is shown the item that waits in place of "syncing".
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type StormResult, storm } from "#src/index.js";

let ran: Promise<StormResult> | null = null;
function seedEight(): Promise<StormResult> {
  ran ??= storm({ seed: 8, kills: 10 });
  return ran;
}

test('no device says "syncing" for good without its host saying that sync is stalled', async () => {
  const result = await seedEight();
  const told = `${result.unfinished}\n${result.kills.join("\n")}`;
  assert.equal(result.unsettled, null, told);
  assert.deepEqual(result.lost, [], told);
  assert.equal(result.stuck, null, told);
  for (const device of result.devices) {
    const said = device.status.received().findLast((record) => record.kind === "status");
    if (said?.kind !== "status" || said.state !== "syncing") continue;
    assert.equal(device.stalled, true, device.name);
    assert.equal(device.log.count("sync-stalled") > 0, true, device.name);
    // What the user is shown then names what waits: the machine counts a blocked item.
    assert.equal(said.detail.blockedCount, 1, device.name);
  }
});

test("after the storm of seed 8 every device is synced", async () => {
  const result = await seedEight();
  assert.equal(result.unfinished, null);
});
