/** The words: plain, calm, whole sentences, and no promise the server cannot keep. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACCOUNT,
  ACTIVITY,
  AUTHENTICATOR,
  BACKUP,
  CODES,
  CONFLICT,
  CONTENT,
  DECIDE,
  DEVICE_STATE_NOT_TOLD,
  DONE,
  EXPORT,
  FIRST,
  FOR_SUPPORT,
  FORGOT,
  LOADING,
  LOCKED,
  LOCKED_DETAILS,
  NEW_VAULT,
  NOT_HERE,
  NOT_OFFERED,
  NOT_OFFERED_DETAILS,
  OLDER_SERVER,
  PAIR,
  PASSKEYS,
  RECOVERY,
  SERVER_SETTINGS,
  SIGN_IN,
  STORAGE,
  UNDO,
  VAULT_RESTORE,
} from "#src/words.js";

/** Every text of a part. What is kept under `details` is for "Details for support" alone. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "function") {
    const made = (value as (...a: unknown[]) => unknown)(3, "x");
    return strings(made);
  }
  if (Array.isArray(value)) return value.flatMap(strings);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([name, part]) =>
      name === "details" ? [] : strings(part),
    );
  }
  return [];
}

/** What this spec's screens say (spec 007), without the sign-in and the first start. */
const PAGE = [
  ACTIVITY,
  BACKUP,
  CONFLICT,
  CONTENT,
  DECIDE,
  DEVICE_STATE_NOT_TOLD,
  DONE,
  EXPORT,
  LOADING,
  LOCKED,
  NEW_VAULT,
  NOT_HERE,
  NOT_OFFERED,
  OLDER_SERVER,
  PAIR,
  RECOVERY,
  SERVER_SETTINGS,
  STORAGE,
  UNDO,
  VAULT_RESTORE,
].flatMap(strings);

const ALL = [
  ...PAGE,
  ACCOUNT,
  AUTHENTICATOR,
  BACKUP,
  CODES,
  CONFLICT,
  CONTENT,
  DECIDE,
  DONE,
  FIRST,
  FORGOT,
  LOCKED,
  NOT_OFFERED,
  PAIR,
  PASSKEYS,
  RECOVERY,
  SIGN_IN,
  UNDO,
  VAULT_RESTORE,
].flatMap(strings);

test("no word of the server's inside, no shouting, no apology", () => {
  assert.ok(ALL.length > 70);
  for (const s of ALL) {
    assert.doesNotMatch(s, /!|\b(please|sorry|oops|error|failed|warning)\b/i, s);
    assert.doesNotMatch(
      s,
      /\b(journal|cursor|epoch|lineage|nonce|reconcile|tombstone|hash|revision|replication)\b/i,
      s,
    );
  }
});

test("a longer text is made of whole sentences", () => {
  for (const s of ALL.filter((x) => x.length > 40)) assert.match(s, /^[A-Z0-9][\s\S]*[.?]$/, s);
});

test("nothing is promised for ever, and what is asked for is not called done", () => {
  for (const s of ALL)
    assert.doesNotMatch(s, /\b(always|never|for ever|forever|guarantee|safe forever)\b/i, s);
  // Said only after the server answered that it was done, so they say what is true by then.
  assert.match(DONE.backup, /is made/);
  assert.match(DONE.vaultRestore, /is being restored/);
  assert.match(CONFLICT.other, /can be restored/);
  assert.match(UNDO.notSent, /Nothing has been sent yet/);
});

test("the page promises nothing for later, and says nowhere that the server does not tell it", () => {
  for (const s of PAGE) {
    assert.doesNotMatch(s, /can't do that yet|not yet offered|does not tell this page/i, s);
    assert.doesNotMatch(s, /\b(coming soon|later version|in a future)\b/i, s);
  }
});

test("raw names are for support alone: no file, setting or command in what the page says", () => {
  for (const s of PAGE) {
    assert.doesNotMatch(s, /ITSYNCS_|admin\.sqlite|\bdocker\b|rebuild-journal|\btoken\b/i, s);
  }
  // They are there, by name, where whoever helps can find them.
  const support = [LOCKED_DETAILS, NOT_OFFERED_DETAILS, BACKUP.details, NEW_VAULT.details].flat();
  assert.match(support.join(" "), /ITSYNCS_RESET_ADMIN/);
  assert.match(support.join(" "), /ITSYNCS_VAULTS/);
  assert.match(support.join(" "), /db\/admin\.sqlite/);
  assert.match(support.join(" "), /docker cp -a itsyncs:\/data/);
  assert.match(EXPORT.details("notes").join(" "), /vaults\/notes/);
  assert.equal(FOR_SUPPORT, "Details for support");
});

test("one name for one thing", () => {
  // A name of an icon is no word of the page.
  for (const s of PAGE.filter((text) => text.includes(" "))) {
    assert.doesNotMatch(s, /second cop(y|ies)|recycle bin|\btrash\b|disk version|web page/i, s);
    assert.doesNotMatch(s, /server's folder|needs you\b|\bpair(ed|ing)?\b/i, s);
  }
});

test("getting back in is said in plain words: no name of a method, and each refusal says what to do", () => {
  const all = [ACCOUNT, AUTHENTICATOR, CODES, FIRST, FORGOT, PASSKEYS, SIGN_IN].flatMap(strings);
  for (const s of all) {
    assert.doesNotMatch(
      s,
      /\b(TOTP|OTP|2FA|MFA|WebAuthn|FIDO2?|scrypt|tokens?|sessions?|credentials?|attestation|authenticator attachment|relying party|RP ID|user verification|resident|discoverable|biometrics?)\b/i,
      s,
    );
  }
  for (const [reason, words] of Object.entries(FORGOT.refused)) {
    assert.match(words, /Nothing was changed|Use |Open |Load |Run /, reason);
  }
  assert.match(FORGOT.refused["no-code"] ?? "", /Run the command again, and type the new code\.$/);
  assert.match(FORGOT.noAnswer, /It is not known whether the password was changed\./);
  // The server's limit is 1024 bytes. A character takes up to 4, so 250 of any kind fit.
  assert.match(FORGOT.refused["password-long"] ?? "", /of 250 characters or fewer\.$/);
  assert.equal(CODES.left(0, 10), "No recovery code is left.");
  assert.equal(CODES.left(1, 10), "1 of 10 recovery codes is left.");
  assert.equal(CODES.left(7, 10), "7 of 10 recovery codes are left.");
});

test("the authenticator app is said in plain words, and every refusal says what was changed and what to do", () => {
  for (const [reason, words] of Object.entries(AUTHENTICATOR.refused)) {
    assert.match(words, /Nothing was changed\./, reason);
  }
  for (const words of [SIGN_IN.code.wrong, SIGN_IN.lost.wrong, FORGOT.app.wrong]) {
    assert.match(words, /Nothing was changed\. .*(Type|Check) /);
  }
  // A wrong clock: both clocks are shown, and nothing says which code would have been right.
  const clock = AUTHENTICATOR.clock("3 Dec 2026, 14:03:27", "3 Dec 2026, 14:13:40");
  assert.match(clock, /it was not taken/);
  assert.match(
    clock,
    /The server's clock shows 3 Dec 2026, 14:03:27\. This device shows 3 Dec 2026, 14:13:40\./,
  );
  assert.doesNotMatch(clock, /minutes (ahead|behind)|earlier|later/);
  // What is not known is not called done, and what is not on is not called on.
  assert.match(AUTHENTICATOR.setup.notKnown, /It is not known whether the app was turned on\./);
  assert.match(AUTHENTICATOR.off.notKnown, /It is not known whether the app was turned off\./);
  assert.match(AUTHENTICATOR.setup.codeHelp, /Until then nothing changes\./);
  assert.match(AUTHENTICATOR.setup.keep(0), /^No recovery code is left\./);
  assert.match(AUTHENTICATOR.setup.keep(7), /You have 7 left\.$/);
  // A recovery code is one proof: the words say so where two are missing.
  assert.match(FORGOT.app.help, /not for both\.$/);
  assert.match(
    FORGOT.server.next,
    /An authenticator app that was on is turned off, and every passkey is removed\.$/,
  );
  assert.equal(FIRST.steps.length, 8);
});

test("passkeys are said in plain words: where they work, what stays, and what a refusal changed", () => {
  for (const [reason, words] of Object.entries(PASSKEYS.refused)) {
    assert.match(words, /Nothing was changed\.|Use /, reason);
  }
  // Nothing chosen is said calmly, with what it means and what to do next.
  assert.match(SIGN_IN.passkey.cancelled, /^Nothing was chosen, so nobody was signed in\. /);
  assert.match(PASSKEYS.add.cancelled, /^Nothing was chosen, so no passkey was added\. /);
  assert.match(
    PASSKEYS.password.cancelled,
    /^Nothing was chosen, so the password was not changed\. /,
  );
  // A passkey belongs to one address, and the password is what stays.
  assert.equal(
    PASSKEYS.address("https://notes.example.com"),
    "A passkey belongs to this address, https://notes.example.com. If the server's address changes, the passkeys stop working, and you sign in with your password.",
  );
  assert.match(PASSKEYS.about, /The password keeps working\.$/);
  assert.match(
    PASSKEYS.remove.lead("Laptop"),
    /"Laptop" no longer signs in\. Your password keeps working\.$/,
  );
  assert.match(PASSKEYS.remove.last, /signing in then needs your password\.$/);
  // Each reason a passkey can't be used here is one sentence.
  const reasons = [
    PASSKEYS.unavailable.plain,
    PASSKEYS.unavailable.browser,
    PASSKEYS.unavailable.elsewhere("https://notes.example.com"),
    PASSKEYS.unavailable.noAddress,
    PASSKEYS.unavailable.signIn,
  ];
  for (const reason of reasons) assert.equal(reason.match(/\.( |$)/g)?.length, 1, reason);
  // What is not known is not called done.
  assert.match(PASSKEYS.add.notKnown, /It is not known whether the passkey was added\./);
  assert.match(PASSKEYS.remove.notKnown, /It is not known whether the passkey was removed\./);
  // Where a passkey lives, in the words the owner knows.
  assert.equal(
    PASSKEYS.row.synced,
    "Kept in your password manager and available on your other devices.",
  );
  assert.equal(PASSKEYS.row.device, "Only on the device it was made on.");
});
