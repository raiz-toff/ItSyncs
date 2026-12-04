import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authTagFromBytes,
  base64UrlDecode,
  base64UrlEncode,
  coldStartIdFromBytes,
  contentHashFromDigest,
  epochIdFromBytes,
  fileIdFromBytes,
  historyCheckFromBytes,
  holdIdFromBytes,
  isAuthTag,
  isBase64UrlOfLength,
  isCanonicalKey,
  isColdStartId,
  isContentHash,
  isDeviceId,
  isEpochId,
  isFileId,
  isHistoryCheck,
  isHoldId,
  isLineageId,
  isOperationId,
  isRevisionId,
  isStandardBase64,
  isVaultId,
  isVaultPath,
  isWellFormedString,
  lineageIdFromBytes,
  operationIdFromBytes,
  revisionIdFromBytes,
  utf8Encode,
} from "#src/index.js";

const bytes = (n: number, start = 0): Uint8Array =>
  Uint8Array.from({ length: n }, (_, i) => start + i);
const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

const ID16: string = "AAECAwQFBgcICQoLDA0ODw"; // bytes 0..15
const ID32: string = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"; // bytes 0..31
const text32 = (): string => ID32;

const guards16 = [
  isOperationId,
  isFileId,
  isRevisionId,
  isLineageId,
  isColdStartId,
  isHoldId,
] as const;

test("a 16-byte identifier is exactly 22 unpadded base64url characters", () => {
  for (const guard of guards16) {
    assert.ok(guard(ID16));
    assert.ok(guard("AAAAAAAAAAAAAAAAAAAAAA")); // all zero bytes
    assert.ok(guard("_-_-_-_-_-_-_-_-_-_-_w")); // the url-safe characters, trailing bits clear
  }
});

test("an identifier is refused in every other spelling", () => {
  const bad: unknown[] = [
    "", // empty
    "AAECAwQFBgcICQoLDA0OD", // 21 characters
    "AAECAwQFBgcICQoLDA0ODwA", // 23 characters
    "AAECAwQFBgcICQoLDA0ODw==", // padded
    "AAECAwQFBgcICQoLDA0ODw ", // trailing space
    " AAECAwQFBgcICQoLDA0ODw",
    "AAECAwQFBgcICQoLDA0OD+", // standard alphabet character
    "AAECAwQFBgcICQoLDA0OD/",
    "AAECAwQFBgcICQoLDA0ODx", // last character leaves non-zero trailing bits
    "AAECAwQFBgcICQoLDA0ODz",
    "AAECAwQFBgcICQoLDA0ODw\n",
    "ÄAECAwQFBgcICQoLDA0ODw",
    ID32, // a digest is not an identifier
    16,
    null,
    undefined,
    {},
    [ID16],
  ];
  for (const guard of guards16) for (const raw of bad) assert.equal(guard(raw), false, String(raw));
});

test("two text forms never name the same 16 bytes", () => {
  // The last character carries four spare bits. Only A, Q, g and w leave them clear.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const accepted = [...alphabet].filter((c) => isOperationId(`AAAAAAAAAAAAAAAAAAAAA${c}`));
  assert.deepEqual(accepted, ["A", "Q", "g", "w"]);
});

test("a history check and an authentication tag are 32 bytes", () => {
  assert.ok(isHistoryCheck(ID32));
  assert.ok(isAuthTag(ID32));
  for (const raw of [ID16, `${text32()}A`, text32().slice(0, -1), `${text32()}=`, "", 5, null]) {
    assert.equal(isHistoryCheck(raw), false);
    assert.equal(isAuthTag(raw), false);
  }
  // 43 characters: the last carries two spare bits, so only 16 of 64 characters are canonical.
  assert.equal(isAuthTag(`${text32().slice(0, -1)}B`), false);
});

test("an epoch is a lowercase version 4 UUID", () => {
  assert.ok(isEpochId("123e4567-e89b-42d3-a456-426614174000"));
  assert.ok(isEpochId("00000000-0000-4000-8000-000000000000"));
  assert.ok(isEpochId("ffffffff-ffff-4fff-bfff-ffffffffffff"));
  for (const bad of [
    "123E4567-E89B-42D3-A456-426614174000", // uppercase
    "123e4567-e89b-12d3-a456-426614174000", // version 1
    "123e4567-e89b-52d3-a456-426614174000", // version 5
    "123e4567-e89b-42d3-c456-426614174000", // variant c
    "123e4567-e89b-42d3-7456-426614174000", // variant 7
    "123e4567e89b42d3a456426614174000", // no hyphens
    "123e4567-e89b-42d3-a456-42661417400", // short
    "123e4567-e89b-42d3-a456-4266141740000", // long
    "{123e4567-e89b-42d3-a456-426614174000}",
    "123e4567-e89b-42d3-a456-42661417400g",
    "",
    5,
    null,
  ]) {
    assert.equal(isEpochId(bad), false, String(bad));
  }
});

test("a content hash is sha256: and 64 lowercase hex characters", () => {
  const ok = `sha256:${"0123456789abcdef".repeat(4)}`;
  assert.ok(isContentHash(ok));
  for (const bad of [
    `sha256:${"0123456789ABCDEF".repeat(4)}`, // uppercase
    `sha256:${"a".repeat(63)}`,
    `sha256:${"a".repeat(65)}`,
    `sha1:${"a".repeat(64)}`,
    `SHA256:${"a".repeat(64)}`,
    "a".repeat(64),
    `sha256:${"g".repeat(64)}`,
    `sha256:${"a".repeat(64)}\n`,
    ` sha256:${"a".repeat(64)}`,
    "",
    null,
    7,
  ]) {
    assert.equal(isContentHash(bad), false, String(bad));
  }
});

test("paths, keys and ids need only one UTF-8 form", () => {
  assert.ok(isVaultPath("notes/a.md"));
  assert.ok(isVaultPath("日本語/é.md"));
  assert.ok(isVaultPath("emoji/\u{1F600}.md")); // a surrogate pair
  assert.ok(isVaultPath("")); // whether a path is acceptable is the path interface's decision
  assert.equal(isVaultPath("bad\ud800.md"), false); // lone high surrogate
  assert.equal(isVaultPath("bad\udc00.md"), false); // lone low surrogate
  assert.equal(isVaultPath("\udc00\ud800"), false); // reversed pair
  assert.equal(isVaultPath(5), false);
  assert.equal(isVaultPath(null), false);
  assert.ok(isCanonicalKey("notes/a.md"));
  assert.equal(isCanonicalKey("\ud800"), false);
  assert.ok(isVaultId("vault-1"));
  assert.ok(isDeviceId("device-1"));
  assert.equal(isVaultId("\ud800"), false);
  assert.equal(isDeviceId(null), false);
});

test("well-formed text and the UTF-8 encoder agree with known encodings", () => {
  assert.ok(isWellFormedString("a\u{1F600}b"));
  assert.equal(isWellFormedString("a\ud83d"), false);
  assert.equal(hex(utf8Encode("")), "");
  assert.equal(hex(utf8Encode("abc")), "616263");
  assert.equal(hex(utf8Encode("é")), "c3a9");
  assert.equal(hex(utf8Encode("€")), "e282ac");
  assert.equal(hex(utf8Encode("\u{1F600}")), "f09f9880");
  assert.equal(hex(utf8Encode("\u{10FFFF}")), "f48fbfbf");
  assert.equal(hex(utf8Encode("\u007f\u0080߿ࠀ￿")), "7fc280dfbfe0a080efbfbf");
  assert.throws(() => utf8Encode("\ud800"), RangeError);
  assert.throws(() => utf8Encode("x\udc00"), RangeError);
});

test("base64url round-trips every length and refuses what is not canonical", () => {
  for (let n = 0; n <= 40; n++) {
    const raw = bytes(n, 200);
    const text = base64UrlEncode(raw);
    assert.equal(text.length, Math.ceil((n * 4) / 3));
    assert.deepEqual(base64UrlDecode(text), raw);
    assert.ok(isBase64UrlOfLength(text, n));
  }
  assert.equal(base64UrlEncode(Uint8Array.from([0xfb, 0xff])), "-_8");
  assert.equal(base64UrlDecode("A"), null); // a length of 1 mod 4 is impossible
  assert.equal(base64UrlDecode("AB=="), null);
  assert.equal(base64UrlDecode("AB"), null); // trailing bits set
  assert.equal(base64UrlDecode("+/8"), null);
});

test("standard base64 with padding is the form chunk bytes take", () => {
  for (const good of ["", "AAAA", "AA==", "AAA=", "TWFu", "+/+/", "QUJD"]) {
    assert.ok(isStandardBase64(good), good);
  }
  for (const bad of ["A", "AAA", "AA=", "A===", "====", "AA=A", "AAA!", "AA A", "-_-_", "AAAA\n"]) {
    assert.equal(isStandardBase64(bad), false, JSON.stringify(bad));
  }
});

test("identifiers built from bytes pass their own guards", () => {
  const b16 = bytes(16);
  assert.equal(operationIdFromBytes(b16), ID16);
  assert.ok(isFileId(fileIdFromBytes(b16)));
  assert.ok(isRevisionId(revisionIdFromBytes(b16)));
  assert.ok(isLineageId(lineageIdFromBytes(b16)));
  assert.ok(isColdStartId(coldStartIdFromBytes(b16)));
  assert.ok(isHoldId(holdIdFromBytes(b16)));
  assert.equal(historyCheckFromBytes(bytes(32)), ID32);
  assert.ok(isAuthTag(authTagFromBytes(bytes(32))));
  assert.throws(() => operationIdFromBytes(bytes(15)), RangeError);
  assert.throws(() => fileIdFromBytes(bytes(17)), RangeError);
  assert.throws(() => historyCheckFromBytes(bytes(16)), RangeError);
  assert.throws(() => authTagFromBytes(bytes(33)), RangeError);
});

test("an epoch built from random bytes is a valid version 4 UUID, whatever the bytes", () => {
  assert.equal(
    epochIdFromBytes(Uint8Array.from({ length: 16 }, () => 0)),
    "00000000-0000-4000-8000-000000000000",
  );
  assert.equal(
    epochIdFromBytes(Uint8Array.from({ length: 16 }, () => 255)),
    "ffffffff-ffff-4fff-bfff-ffffffffffff",
  );
  for (let i = 0; i < 64; i++) assert.ok(isEpochId(epochIdFromBytes(bytes(16, i * 3))));
  assert.throws(() => epochIdFromBytes(bytes(15)), RangeError);
});

test("a content hash built from a digest is sha256: plus lowercase hex", () => {
  assert.equal(contentHashFromDigest(bytes(32)), `sha256:${hex(bytes(32))}`);
  assert.ok(isContentHash(contentHashFromDigest(bytes(32, 200))));
  assert.throws(() => contentHashFromDigest(bytes(31)), RangeError);
});
