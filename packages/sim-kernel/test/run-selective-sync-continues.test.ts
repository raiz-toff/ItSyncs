/**
 * Section 12, `selective-sync`: a folder the user's rules exclude before and after a change of the rules
 * was excluded all along, so the ledger's rule for it goes on and its beginning stays where it was
 * (user-choices seeds 18 and 30: a file put there under the first rules was judged as put there before
 * the second). A folder the change adds begins then, and one it leaves out ends then.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { ScriptedRun } from "#src/run.js";

type Rule = { readonly kind: string; readonly pathRule?: string; readonly device?: string };

test("a rule that a change of the rules keeps goes on", () => {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  const exclude = (...folders: string[]) =>
    run.apply({
      kind: "selective-sync",
      device: "A",
      excludedFolders: folders as VaultPath[],
    });
  const standing = () =>
    run.ledger.log.causes
      .filter((c) => c.kind === "selective-sync" && run.ledger.causeInForce(c))
      .map((c) => [(c as Rule).pathRule, c.at]);
  exclude("daily");
  const [daily] = standing();
  exclude("daily", "archive");
  const both = standing();
  assert.deepEqual(both[0], daily);
  assert.equal(both[1]?.[0], "archive/");
  assert.ok(Number(both[1]?.[1]) > Number(daily?.[1]), "the new rule begins at the change");
  exclude("archive");
  assert.deepEqual(standing(), [both[1]], "the folder left out is included again");
  exclude("daily", "archive");
  assert.ok(Number(standing().find((r) => r[0] === "daily/")?.[1]) > Number(both[1]?.[1]));
  exclude();
  assert.deepEqual(standing(), []);
});
