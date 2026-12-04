/**
 * The seen map's rules one by one, with near misses (data-model 3.11). The random sequences are in
 * `seen-map-properties.test.ts`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, LocalId } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import {
  begin,
  decideDelete,
  decideEcho,
  end,
  isUsers,
  knowsStanding,
  listed,
  listing,
  NOTHING_SEEN,
  type OwnStep,
  receive,
  type Seen,
  type SeenEvent,
  type Stamp,
} from "#src/identity/seen-map.js";
import { A_MD, B_MD, path } from "./harness.js";

const paths = new ScriptedPathPolicy();
const C_MD = path("notes/c.md");
const TODO = path("todo.md");

class Map1 {
  seen: Seen = NOTHING_SEEN;
  on(event: SeenEvent, returning: LocalId | null = null): Stamp {
    const [seen, , stamp] = receive(this.seen, paths, event, { returning: () => returning });
    this.seen = seen;
    return stamp;
  }
  step(step: OwnStep, ...inFlight: SeenEvent[]): readonly Stamp[] {
    this.seen = begin(this.seen, step);
    for (const event of inFlight) this.on(event);
    const [seen, resolved] = end(this.seen, paths, true);
    this.seen = seen;
    return resolved.map((r) => r.stamp);
  }
  at(p: typeof A_MD): LocalId | undefined {
    return this.seen.at.get(p);
  }
}

const create = (p: typeof A_MD): SeenEvent => ({ kind: "create", path: p });
const modify = (p: typeof A_MD): SeenEvent => ({ kind: "modify", path: p });
const remove = (p: typeof A_MD): SeenEvent => ({ kind: "delete", path: p });
const rename = (p: typeof A_MD, toPath: typeof A_MD): SeenEvent => ({
  kind: "rename",
  path: p,
  toPath,
});
const write = (local: number, p: typeof A_MD): OwnStep => ({
  local: local as LocalId,
  vacates: null,
  puts: { path: p, empty: true, hash: null },
});
const local = (stamp: Stamp): LocalId | null => (stamp.kind === "local" ? stamp.local : null);

test("rule 7: a save where nothing is known is a new file, and the next one there is the same", () => {
  const map = new Map1();
  const first = local(map.on(create(A_MD)));
  assert.equal(local(map.on(modify(A_MD))), first);
  assert.notEqual(local(map.on(create(B_MD))), first, "near miss: another path");
});

test("rule 7a: a modify in a gap is the missing file, a create is not", () => {
  const back = 9 as LocalId;
  assert.equal(local(new Map1().on(modify(A_MD), back)), back);
  assert.notEqual(local(new Map1().on(create(A_MD), back)), back);
});

test("rules 8 and 23: a file saved where its delete waits is the same file, unless the folder moved between", () => {
  const map = new Map1();
  const kept = local(map.on(create(A_MD))) as LocalId;
  map.on(remove(A_MD));
  const again = map.on(create(A_MD));
  assert.equal(again.kind === "local" && again.resumes, kept);
  const [seen, real] = decideDelete(map.seen, paths, 2, kept, A_MD, true);
  assert.equal(real, false);
  assert.equal(seen.at.get(A_MD), kept, "the map names the one file");
  const moved = new Map1();
  const gone = local(moved.on(create(A_MD))) as LocalId;
  moved.on(remove(A_MD));
  moved.on(create(B_MD));
  moved.on(rename(path("notes"), path("daily")));
  moved.on(create(A_MD));
  assert.equal(decideDelete(moved.seen, paths, 2, gone, A_MD, true)[1], true, "near miss");
});

test("rule 8: what was saved there and moved away ends it, and the next file there is another (BH)", () => {
  const map = new Map1();
  const gone = local(map.on(create(A_MD))) as LocalId;
  map.on(remove(A_MD));
  map.on(create(A_MD));
  map.on(rename(A_MD, B_MD));
  const next = map.on(create(A_MD));
  assert.equal(next.kind === "local" && next.resumes, undefined);
  assert.equal(decideDelete(map.seen, paths, 2, gone, A_MD, true)[1], true);
});

test("rule 22: the disk may say a file is still there, and never that another one was deleted", () => {
  const map = new Map1();
  const file = local(map.on(create(A_MD))) as LocalId;
  map.on(remove(A_MD));
  assert.equal(decideDelete(map.seen, paths, 2, file, A_MD, false)[1], true);
  const [back, real] = decideDelete(map.seen, paths, 2, file, A_MD, true);
  assert.equal(real, false, "a file the map does not know is the same one saved again");
  assert.equal(back.at.get(A_MD), file);
  map.on(rename(B_MD, A_MD));
  assert.equal(
    decideDelete(map.seen, paths, 2, file, A_MD, true)[1],
    true,
    "another file is there",
  );
});

test("rules 10 to 12a: a rename carries its file, a folder its members, and a repeat nothing", () => {
  const map = new Map1();
  const a = local(map.on(create(A_MD)));
  const b = local(map.on(create(TODO)));
  const onto = map.on(rename(A_MD, TODO));
  assert.deepEqual(onto, { kind: "local", local: a, displaces: b });
  assert.equal(map.at(TODO), a);
  assert.equal(map.on(rename(A_MD, TODO)).kind, "none", "the same move reported again");
  const c = local(map.on(create(C_MD)));
  const folder = map.on(rename(path("notes"), path("daily")));
  const to = path("daily/c.md");
  assert.deepEqual(folder, {
    kind: "folder",
    members: [{ local: c, from: C_MD, to }],
  });
  assert.equal(map.on(rename(C_MD, to)).kind, "none", "the child's rename after its folder's");
  const unknown = map.on(rename(path("outside.md"), B_MD));
  assert.equal(unknown.kind === "local" && unknown.unknownSource, true);
});

test("rule 9: the first delete after the device's own removal is its echo, the second the user's", () => {
  const map = new Map1();
  const file = local(map.on(create(A_MD))) as LocalId;
  map.step({ local: file, vacates: { path: A_MD, echo: "delete" }, puts: null });
  assert.equal(map.on(remove(A_MD)).kind, "own");
  const next = local(map.on(create(A_MD)));
  assert.equal(local(map.on(remove(A_MD))), next);
  // Near miss: a step that found its work done removed nothing, so no echo is expected.
  const done = new Map1();
  const there = local(done.on(create(A_MD))) as LocalId;
  done.seen = begin(done.seen, {
    local: there,
    vacates: { path: A_MD, echo: "delete" },
    puts: null,
  });
  [done.seen] = end(done.seen, paths, true, false);
  const saved = local(done.on(create(A_MD)));
  assert.equal(local(done.on(remove(A_MD))), saved);
});

test("rule 14: events received while a step is in flight are told apart by what they show", () => {
  const map = new Map1();
  // A file came and went at the target before the step found it empty: the rename is that file's.
  const [made, moved] = map.step(write(50, A_MD), create(A_MD), rename(A_MD, B_MD));
  assert.equal(local(moved as Stamp), local(made as Stamp));
  assert.notEqual(local(moved as Stamp), 50);
  assert.equal(map.at(A_MD), 50);
  // Near miss: nothing came there before it, so the rename is of the file the step put there.
  const late = new Map1();
  const [taken] = late.step(write(50, A_MD), rename(A_MD, B_MD));
  assert.equal(local(taken as Stamp), 50);
  assert.equal(late.at(B_MD), 50);
});

test("rule 15: a rename along the device's own move waits for a look at its source", () => {
  const map = new Map1();
  const file = local(map.on(create(A_MD))) as LocalId;
  map.step({
    local: file,
    vacates: { path: A_MD, echo: "rename" },
    puts: { path: B_MD, empty: true, hash: null },
  });
  assert.equal(map.on(rename(A_MD, B_MD)).kind, "own", "nothing refilled the source");
  const other = local(map.on(create(A_MD))) as LocalId;
  assert.deepEqual(map.on(rename(A_MD, B_MD)), { kind: "echo-or", local: other });
  const n = map.seen.n;
  assert.equal(map.on(remove(A_MD)).kind, "pending");
  assert.equal(isUsers(map.seen, paths, n, false), false, "the source is filled");
  assert.equal(isUsers(map.seen, paths, n, true), false, "the delete behind it emptied the source");
  const [seen, resolved] = decideEcho(map.seen, paths, n, false);
  assert.deepEqual(
    resolved.map((r) => local(r.stamp)),
    [other],
  );
  assert.equal(seen.at.get(B_MD), file);
});

test("rule 17: what left a path unseen before a step filled it takes the next event there", () => {
  const map = new Map1();
  const left = local(map.on(create(A_MD))) as LocalId;
  map.step(write(50, A_MD));
  const stamp = map.on(remove(A_MD));
  assert.deepEqual(stamp, { kind: "local", local: left, provided: { path: A_MD, step: 50 } });
  assert.equal(map.at(A_MD), 50);
  const shown = new Map1();
  shown.on(create(A_MD));
  shown.step(write(50, A_MD));
  shown.on(modify(A_MD));
  assert.equal(local(shown.on(remove(A_MD))), 50, "near miss: an arrival was shown since");
});

test("rule 29: a listing corrects the map, but not where an event came since", () => {
  const map = new Map1();
  const a = local(map.on(create(A_MD)));
  map.on(create(B_MD));
  map.seen = listing(map.seen);
  const c = local(map.on(create(C_MD)));
  map.seen = listed(
    map.seen,
    paths,
    [A_MD, TODO],
    () => false,
    () => null,
  );
  assert.equal(map.at(A_MD), a);
  assert.equal(map.at(B_MD), undefined, "gone with no event");
  assert.equal(map.at(C_MD), c, "an event came since the listing was asked for");
  assert.notEqual(map.at(TODO), undefined, "found with no event");
});

test("a delete of a file known only by what may be a late echo says so", () => {
  const map = new Map1();
  map.step(write(50, A_MD));
  map.on(remove(A_MD));
  map.on(create(A_MD));
  const stamp = map.on(remove(A_MD));
  assert.equal(stamp.kind === "local" && stamp.suspect, true);
  const sure = new Map1();
  sure.on(create(A_MD));
  assert.equal("suspect" in sure.on(remove(A_MD)), false);
});

test("rule 22 (iii): the map says what the disk shows only where it knows it", () => {
  const hash = "h1" as ContentHash;
  const other = "h2" as ContentHash;
  const known = (map: Map1, is: ContentHash): boolean => knowsStanding(map.seen, paths, A_MD, is);
  assert.equal(known(new Map1(), hash), false, "it holds nothing there");
  const users = new Map1();
  users.on(create(A_MD));
  assert.equal(known(users, hash), true);
  const own = new Map1();
  own.step({ ...write(50, A_MD), puts: { path: A_MD, empty: true, hash } });
  assert.equal(known(own, hash), true);
  assert.equal(known(own, other), false, "other bytes than the device wrote");
  own.on(modify(A_MD));
  assert.equal(known(own, other), true, "the user saved it since");
  own.seen = begin(own.seen, write(51, A_MD));
  assert.equal(known(own, other), false, "a step is in flight there");
});
