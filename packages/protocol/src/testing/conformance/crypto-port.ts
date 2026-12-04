import { type AuthTag, isAuthTag } from "../../ids.js";
import type { CryptoPort } from "../../ports/index.js";
import { utf8Encode } from "../../text.js";
import { type ConformanceHarness, type KitReport, runKit } from "./harness.js";

export interface CryptoPortSubject {
  readonly port: CryptoPort;
  /** A port holding a different secret. */
  readonly otherSecret: CryptoPort;
}

const DOMAIN = "kit-domain";
const FIELDS = [utf8Encode("vault"), utf8Encode("device"), Uint8Array.of(0, 255, 7)];

/** SHA-256 of the ASCII bytes `abc` (FIPS 180-4). */
const ABC_DIGEST = Uint8Array.of(
  0xba,
  0x78,
  0x16,
  0xbf,
  0x8f,
  0x01,
  0xcf,
  0xea,
  0x41,
  0x41,
  0x40,
  0xde,
  0x5d,
  0xae,
  0x22,
  0x23,
  0xb0,
  0x03,
  0x61,
  0xa3,
  0x96,
  0x17,
  0x7a,
  0x9c,
  0xb4,
  0x10,
  0xff,
  0x61,
  0xf2,
  0x00,
  0x15,
  0xad,
);

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Another spelling of the same 32 bytes, made by setting a trailing bit the encoding ignores. */
function respelled(tag: AuthTag): AuthTag {
  const last = BASE64URL.indexOf(tag.charAt(tag.length - 1));
  return `${tag.slice(0, -1)}${BASE64URL.charAt(last | 1)}` as AuthTag;
}

function flipped(tag: AuthTag): AuthTag {
  const first = BASE64URL.indexOf(tag.charAt(0));
  return `${BASE64URL.charAt((first + 1) % 64)}${tag.slice(1)}` as AuthTag;
}

/** Rules of table-h-interfaces section 14. */
export function runCryptoPortConformance(
  harness: ConformanceHarness<CryptoPortSubject>,
): Promise<KitReport> {
  const { assert } = harness;
  return runKit(harness, "CryptoPort", {
    "hash is SHA-256 of exactly the given bytes": async () => {
      const { port } = await harness.make();
      const input = utf8Encode("abc");
      assert.deepEqual(port.hash(input), ABC_DIGEST, "the digest of abc");
      assert.deepEqual(input, utf8Encode("abc"), "hashing leaves the bytes unchanged");
    },
    "verify accepts the tag that tag produced": async () => {
      const { port } = await harness.make();
      const tag = port.tag(DOMAIN, FIELDS);
      assert.ok(isAuthTag(tag), "a tag is a 32-byte base64url value");
      assert.equal(port.tag(DOMAIN, FIELDS), tag, "the same input gives the same tag");
      assert.equal(port.verify(DOMAIN, FIELDS, tag), true, "verify accepts its own tag");
    },
    "verify rejects another domain or other fields": async () => {
      const { port } = await harness.make();
      const tag = port.tag(DOMAIN, FIELDS);
      assert.equal(port.verify("other-domain", FIELDS, tag), false, "another domain");
      assert.equal(port.verify(DOMAIN, FIELDS.slice(1), tag), false, "a missing field");
      assert.equal(
        port.verify(DOMAIN, [...FIELDS, new Uint8Array(0)], tag),
        false,
        "an extra field",
      );
      assert.equal(port.verify(DOMAIN, [...FIELDS].reverse(), tag), false, "reordered fields");
    },
    "moving bytes across a field or domain boundary changes the tag": async () => {
      const { port } = await harness.make();
      const ab = utf8Encode("ab");
      const c = utf8Encode("c");
      const a = utf8Encode("a");
      const bc = utf8Encode("bc");
      assert.notEqual(port.tag(DOMAIN, [ab, c]), port.tag(DOMAIN, [a, bc]), "field boundary");
      assert.notEqual(port.tag("ab", [c]), port.tag("a", [bc]), "domain boundary");
      assert.notEqual(
        port.tag(DOMAIN, [ab]),
        port.tag(DOMAIN, [ab, new Uint8Array(0)]),
        "empty field",
      );
    },
    "verify rejects an altered, respelled or malformed tag": async () => {
      const { port } = await harness.make();
      const tag = port.tag(DOMAIN, FIELDS);
      assert.equal(port.verify(DOMAIN, FIELDS, flipped(tag)), false, "an altered tag");
      assert.notEqual(respelled(tag), tag, "the respelled tag is a different string");
      assert.equal(port.verify(DOMAIN, FIELDS, respelled(tag)), false, "a respelled tag");
      assert.equal(port.verify(DOMAIN, FIELDS, "" as AuthTag), false, "an empty tag");
      assert.equal(port.verify(DOMAIN, FIELDS, "not a tag" as AuthTag), false, "a malformed tag");
    },
    "a tag made under another secret is rejected": async () => {
      const { port, otherSecret } = await harness.make();
      const foreign = otherSecret.tag(DOMAIN, FIELDS);
      assert.notEqual(foreign, port.tag(DOMAIN, FIELDS), "secrets give different tags");
      assert.equal(port.verify(DOMAIN, FIELDS, foreign), false, "a foreign tag is rejected");
    },
    "the secret and its generation survive restart": async () => {
      const subject = await harness.make();
      const tag = subject.port.tag(DOMAIN, FIELDS);
      const generation = subject.port.generation();
      assert.ok(Number.isSafeInteger(generation) && generation >= 0, "generation is a count");
      const reopened = await harness.crashAndReopen(subject);
      assert.equal(reopened.port.generation(), generation, "the generation is kept");
      assert.equal(reopened.port.verify(DOMAIN, FIELDS, tag), true, "an old tag still verifies");
      assert.equal(reopened.port.tag(DOMAIN, FIELDS), tag, "the secret is unchanged");
    },
  });
}
