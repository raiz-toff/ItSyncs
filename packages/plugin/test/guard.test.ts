import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkTestVault,
  GUARD_FILE,
  GUARD_HOLDS_MS,
  GUARD_LINE,
  type GuardRefusal,
  NotATestVault,
  refusalText,
  VaultGuard,
} from "#src/index.js";

function vault(files: Record<string, string>) {
  return {
    asked: 0,
    async list() {
      this.asked++;
      return { files: Object.keys(files), folders: [] };
    },
    async read(path: string) {
      const text = files[path];
      if (text === undefined) throw new Error("no such file");
      return text;
    },
  };
}

test("only a vault that says so in the exact note is a test vault", async () => {
  const why = async (files: Record<string, string>): Promise<GuardRefusal | null> => {
    const answer = await checkTestVault(vault(files));
    return answer.ok ? null : answer.why;
  };
  assert.equal(await why({ [GUARD_FILE]: `${GUARD_LINE}\nmore` }), null);
  assert.equal(await why({ [GUARD_FILE]: GUARD_LINE }), null);
  assert.equal(await why({ [`/${GUARD_FILE}`]: GUARD_LINE, [GUARD_FILE]: GUARD_LINE }), null);
  assert.equal(await why({ "a.md": GUARD_LINE }), "no-note");
  assert.equal(await why({ "itsyncs-test-vault.md": GUARD_LINE }), "no-note");
  assert.equal(await why({ [`sub/${GUARD_FILE}`]: GUARD_LINE }), "no-note");
  for (const text of [
    "",
    ` ${GUARD_LINE}`,
    `# ${GUARD_LINE}`,
    `${GUARD_LINE}.`,
    "i am a test vault",
  ]) {
    assert.equal(await why({ [GUARD_FILE]: text }), "first-line", text);
  }
  const broken = { list: async () => Promise.reject(new Error("no")), read: async () => "" };
  assert.deepEqual(await checkTestVault(broken), { ok: false, why: "unreadable" });
  for (const each of ["no-note", "unreadable", "first-line"] as const) {
    assert.match(refusalText(each), /never with your real notes/);
  }
});

test("a good answer holds for a moment, and a vault that stops saying it is refused", async () => {
  const files: Record<string, string> = { [GUARD_FILE]: GUARD_LINE };
  const adapter = vault(files);
  let now = 0;
  const refused: GuardRefusal[] = [];
  const guard = new VaultGuard({ adapter, nowMs: () => now, refused: (why) => refused.push(why) });
  await Promise.all([guard.fresh(), guard.fresh()]);
  assert.equal(adapter.asked, 1);
  now = GUARD_HOLDS_MS;
  assert.equal(guard.fresh(), null);
  now++;
  delete files[GUARD_FILE];
  await assert.rejects(guard.fresh() as Promise<void>, NotATestVault);
  await assert.rejects(guard.fresh() as Promise<void>, NotATestVault);
  assert.deepEqual(refused, ["no-note", "no-note"]);
});
