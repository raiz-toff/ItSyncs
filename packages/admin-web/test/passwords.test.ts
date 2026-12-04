/** A new password: what the page checks itself, and where it says what the server refused. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { changeProblem, longEnough, setupCodeProblem } from "#src/lib/passwords.js";

test("a new password the server refuses is explained under the new password, in its own words", () => {
  assert.deepEqual(changeProblem({ kind: "refused", reason: "password-short" }), {
    field: "password",
    words: "Use at least 12 characters for the new password.",
  });
  const long = changeProblem({ kind: "refused", reason: "password-long" });
  assert.equal(long.field, "password");
  assert.match(long.words, /^That password is too long for the server\./);
  // What is about the password of now stays there.
  assert.deepEqual(changeProblem({ kind: "refused", reason: "wrong-password" }), {
    field: "current",
    words: "That password does not match. Nothing was changed.",
  });
  assert.equal(changeProblem({ kind: "refused", reason: "rate-limited" }).field, "current");
  const none = changeProblem({ kind: "no-answer" });
  assert.match(none.words, /It is not known whether the password was changed\./);
  for (const reason of ["password-short", "password-long", "wrong-password", "something-new"]) {
    const { words } = changeProblem({ kind: "refused", reason });
    assert.doesNotMatch(words, /undefined|null/);
  }
});

test("twelve characters are counted as the server counts them, on every form that asks for a new password", () => {
  assert.equal(longEnough("abcdefghijk"), false);
  assert.equal(longEnough("abcdefghijkl"), true);
  // One letter on some keyboards, two for the server: the ligature of f and i.
  const ligature = "abcdefghijﬁ";
  assert.equal([...ligature].length, 11);
  assert.equal(longEnough(ligature), true);
  // One sign typed as two, which the server takes for one.
  const accent = "é";
  assert.equal([...`abcdefghijk${accent}`].length, 13);
  assert.equal(longEnough(`abcdefghij${accent}`), false, "eleven for the server");
  assert.equal(longEnough(`abcdefghijk${accent}`), true);
  // A sign outside the first plane is one character, not two.
  assert.equal(longEnough("\u{1F600}".repeat(11)), false);
  assert.equal(longEnough("\u{1F600}".repeat(12)), true);
});

test("a setup code that is refused at the password step is known as what it is", () => {
  assert.equal(setupCodeProblem("expired"), "expired");
  assert.equal(setupCodeProblem("wrong"), "wrong");
  assert.equal(setupCodeProblem("already-used"), "already-used");
  assert.equal(setupCodeProblem("too-many-tries"), "too-many-tries");
  assert.equal(setupCodeProblem("rate-limited"), "too-many-tries");
  for (const other of ["password-short", "server-busy", "starting", "toString", ""]) {
    assert.equal(setupCodeProblem(other), null, other);
  }
});
