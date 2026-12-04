/**
 * FR-119 with decisions AA and BD in the ledger (seeds 3872, 4341, 4749, 5009, 5280). F's local file
 * left P on device A without A taking that in, so a later save at P continues F for the ledger. But A
 * no longer binds F at P, or reports it missing there, so for it the save is a new file and it sends a
 * create. The new server file is the user's new file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Seq } from "@obsidockd/protocol";
import {
  clauses,
  commitsNew,
  crash,
  delivered,
  inFamily,
  queue,
  REPORTED,
  read,
  restart,
  save,
  sendCreate,
  userMove,
  webChange,
} from "./history-kit.js";
import { A, C2, E1, F, file, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/b.md");
const Y = path("daily/c.md");
const Z = path("daily/z.md");
const G = file("G");

function created(w: World, queued = true): World {
  read(w, P, C2);
  if (queued) queue(w, "OC", { path: P }, C2);
  sendCreate(w, "OC", P, C2);
  commitsNew(w, "OC", P, C2, G);
  return w;
}

function leftUnseen(): World {
  const w = new World();
  crash(w);
  userMove(w, P, Q);
  restart(w);
  return w;
}

describe("seed 3872: the device took in that the server has the file at another path", () => {
  interface Options {
    readonly takenIn?: boolean;
    /** The sequence the device durably applied after the response; the entry's own is 100. */
    readonly applied?: bigint;
    readonly backAtP?: boolean;
    readonly after?: boolean;
    readonly queued?: boolean;
  }
  function world(options: Options = {}): World {
    const w = leftUnseen();
    const move = (): void => {
      webChange(w, "RM", "move", F, Y);
      delivered(w, "RM", "move", F, Y);
      if (options.takenIn ?? true) {
        w.ledger.recordEntryApplied({
          device: A,
          epoch: E1,
          seq: (options.applied ?? 100n) as Seq,
        });
      }
      if (options.backAtP) {
        webChange(w, "RB", "move", F, P);
        delivered(w, "RB", "move", F, P);
        webChange(w, "RO", "move", F, Y);
      }
    };
    if (!options.after) move();
    save(w, P, C2, null);
    if (options.after) move();
    return created(w, options.queued ?? true);
  }

  test("the create is explained, and the user's file there goes on as the new one", () => {
    const w = world();
    assert.deepEqual(clauses(w), []);
    assert.ok(inFamily(w, F, G));
    assert.equal(w.ledger.identity.occupant(A, P)?.logical, w.ledger.identity.linkOf(G));
  });

  test("user-choices seed 23: so it is once the device applied a later entry, after the response", () => {
    assert.deepEqual(clauses(world({ applied: 101n })), []);
  });

  for (const [why, options] of [
    ["the device never took the entry in", { takenIn: false }],
    ["the device applied an earlier entry only", { applied: 99n }],
    ["the last response has the file back at the path", { backAtP: true }],
    ["the entry came after the save", { after: true }],
    ["no create was queued there", { queued: false }],
  ] as const) {
    test(`still reported: ${why}`, () => {
      assert.ok(clauses(world(options)).includes(REPORTED));
    });
  }
});

describe("seed 4341: the missing item went with the file to where a response gave it", () => {
  function world(given: boolean, item: typeof Y): World {
    const w = leftUnseen();
    w.ledger.noteMissingItem(A, F, P);
    webChange(w, "RM", "move", F, Y);
    if (given) delivered(w, "RM", "move", F, Y);
    w.ledger.noteMissingItem(A, F, item);
    w.ledger.noteMissingItem(A, F, null);
    save(w, P, C2, null);
    return created(w);
  }

  test("the create is explained", () => {
    assert.deepEqual(clauses(world(true, Y)), []);
  });

  test("still reported: the device's item alone names the other path", () => {
    assert.ok(clauses(world(false, Y)).includes(REPORTED));
  });

  test("still reported: the item names a third path", () => {
    assert.ok(clauses(world(true, Z)).includes(REPORTED));
  });
});

describe("seeds 5009, 5280: the harness made the file disappear, and the device reported it missing", () => {
  interface Options {
    readonly gone?: boolean;
    readonly reported?: boolean;
    readonly down?: boolean;
    readonly queued?: boolean;
  }
  function world(options: Options = {}): World {
    const w = new World();
    crash(w);
    if (options.gone ?? true) {
      w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    }
    restart(w);
    if (options.reported ?? true) w.ledger.noteMissingItem(A, F, P);
    if (options.down) crash(w);
    save(w, P, C2, null);
    if (options.down) restart(w);
    webChange(w, "RM", "move", F, Y);
    read(w, P, C2);
    if (options.queued ?? true) queue(w, "OC", { path: P }, C2);
    sendCreate(w, "OC", P, C2);
    commitsNew(w, "OC", P, C2, G);
    return w;
  }

  test("the create of what the user then saved there is explained", () => {
    assert.deepEqual(clauses(world()), []);
  });

  for (const [why, options] of [
    ["nothing made the file disappear", { gone: false }],
    ["the device did not report it missing", { reported: false }],
    ["the save was made while the device was down", { down: true }],
    ["no create was queued there", { queued: false }],
  ] as const) {
    test(`still reported: ${why}`, () => {
      assert.ok(clauses(world(options)).includes(REPORTED));
    });
  }
});

describe("user-choices seed 875: it disappeared, and the device bound it where the server had moved it", () => {
  interface Options {
    readonly gone?: boolean;
    readonly takenIn?: boolean;
    readonly backAtP?: boolean;
    readonly after?: boolean;
  }
  /** The save at P is made while the device is down, with F missing at Y by then. */
  function world(options: Options = {}): World {
    const { gone = true, takenIn = true, backAtP = false, after = false } = options;
    const w = new World();
    crash(w);
    if (gone) w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    restart(w);
    const moved = (): void => {
      const name = backAtP ? "RB" : "RM";
      webChange(w, "RM", "move", F, Y);
      delivered(w, "RM", "move", F, Y);
      if (takenIn) w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 100n as Seq });
      if (backAtP) {
        webChange(w, name, "move", F, P);
        delivered(w, name, "move", F, P);
      }
    };
    if (!after) moved();
    crash(w);
    save(w, P, C2, null);
    restart(w);
    if (after) moved();
    read(w, P, C2);
    queue(w, "OC", { path: P }, C2);
    if (backAtP) webChange(w, "RO", "move", F, Y);
    sendCreate(w, "OC", P, C2);
    commitsNew(w, "OC", P, C2, G);
    return w;
  }

  test("the create of what the user then saved there is explained", () => {
    assert.deepEqual(clauses(world()), []);
  });

  for (const [why, options] of [
    ["nothing made the file disappear", { gone: false }],
    ["the device never took the move in", { takenIn: false }],
    ["the last response has the file back at the path", { backAtP: true }],
    ["the move came after the save", { after: true }],
  ] as [string, Options][]) {
    test(`still reported: ${why}`, () => {
      assert.ok(clauses(world(options)).includes(REPORTED));
    });
  }
});

describe("seed 4749: moved off unseen, reported missing, then deleted and revived for the device", () => {
  function world(reported: boolean): World {
    const w = leftUnseen();
    if (reported) w.ledger.noteMissingItem(A, F, P);
    webChange(w, "RD", "delete", F, P);
    delivered(w, "RD", "delete", F, P);
    webChange(w, "RV", "revival", F, P);
    delivered(w, "RV", "revival", F, P);
    if (reported) w.ledger.noteMissingItem(A, F, null);
    save(w, P, C2, null);
    return created(w);
  }

  test("the create of the first save there is explained", () => {
    assert.deepEqual(clauses(world(true)), []);
  });

  test("still reported: the device never reported the file missing there", () => {
    assert.ok(clauses(world(false)).includes(REPORTED));
  });
});
