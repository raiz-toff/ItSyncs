import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import {
  type AuthTag,
  authTagFromBytes,
  base64UrlDecode,
  type CryptoPort,
  hmacSha256,
  sha256,
  sha256ContentHash,
  utf8Encode,
} from "#src/index.js";
import {
  type CryptoPortSubject,
  createHarness,
  FixedSecretCrypto,
  failedKitCases,
  runCryptoPortConformance,
} from "#src/testing/index.js";

/** A small deterministic generator, so every run checks the same inputs. */
function pseudoBytes(length: number, seed: number): Uint8Array {
  let state = (seed * 2654435761 + 1) >>> 0;
  return Uint8Array.from({ length }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 24;
  });
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const nodeSha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const nodeHmac = (key: Uint8Array, message: Uint8Array): string =>
  createHmac("sha256", key).update(message).digest("hex");

test("sha256 matches node:crypto for every length across the padding boundaries", () => {
  for (let length = 0; length <= 300; length++) {
    const bytes = pseudoBytes(length, length);
    assert.equal(hex(sha256(bytes)), nodeSha256(bytes), `length ${length}`);
  }
});

test("sha256 matches node:crypto for larger inputs", () => {
  for (const length of [1024, 4096, 65_535, 65_536, 1_000_003]) {
    const bytes = pseudoBytes(length, length);
    assert.equal(hex(sha256(bytes)), nodeSha256(bytes), `length ${length}`);
  }
});

test("sha256 matches the published FIPS 180-4 vectors", () => {
  assert.equal(
    hex(sha256(new Uint8Array(0))),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  assert.equal(
    hex(sha256(utf8Encode("abc"))),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.equal(
    hex(sha256(new Uint8Array(1_000_000).fill(0x61))),
    "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
  );
});

test("sha256 hashes only the bytes of a view and leaves them unchanged", () => {
  const backing = pseudoBytes(200, 3);
  const before = Uint8Array.from(backing);
  const view = backing.subarray(17, 150);
  assert.equal(hex(sha256(view)), nodeSha256(before.subarray(17, 150)));
  assert.deepEqual(backing, before);
});

test("hmacSha256 matches node:crypto across key and message lengths", () => {
  for (const keyLength of [0, 1, 31, 32, 63, 64, 65, 100, 200]) {
    for (const messageLength of [0, 1, 55, 56, 63, 64, 65, 300]) {
      const key = pseudoBytes(keyLength, keyLength + 1);
      const message = pseudoBytes(messageLength, messageLength + 2);
      assert.equal(
        hex(hmacSha256(key, message)),
        nodeHmac(key, message),
        `key ${keyLength}, message ${messageLength}`,
      );
    }
  }
});

test("hmacSha256 matches the published RFC 4231 vectors", () => {
  assert.equal(
    hex(hmacSha256(new Uint8Array(20).fill(0x0b), utf8Encode("Hi There"))),
    "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
  );
  assert.equal(
    hex(hmacSha256(utf8Encode("Jefe"), utf8Encode("what do ya want for nothing?"))),
    "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
  );
  assert.equal(
    hex(
      hmacSha256(
        new Uint8Array(131).fill(0xaa),
        utf8Encode("Test Using Larger Than Block-Size Key - Hash Key First"),
      ),
    ),
    "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54",
  );
});

test("sha256ContentHash names the digest of exactly the bytes", () => {
  assert.equal(
    sha256ContentHash(utf8Encode("abc")),
    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

type Reopenable = CryptoPort & { reopen(): Reopenable };

function harnessOver(make: () => Reopenable) {
  type Subject = CryptoPortSubject & { port: Reopenable };
  return createHarness<Subject>({
    make: () => ({
      port: make(),
      otherSecret: new FixedSecretCrypto({ secret: utf8Encode("a different secret") }),
    }),
    reopen: (subject) => ({ ...subject, port: subject.port.reopen() }),
  });
}

test("FixedSecretCrypto passes the kit", async () => {
  const report = await runCryptoPortConformance(harnessOver(() => new FixedSecretCrypto()));
  assert.equal(report.cases.length, 7);
});

test("FixedSecretCrypto reports the scripted generation", () => {
  assert.equal(new FixedSecretCrypto({ generation: 4 }).generation(), 4);
  assert.equal(new FixedSecretCrypto({ generation: 4 }).reopen().generation(), 4);
});

const SECRET = utf8Encode("faulty secret");

/** Concatenates domain and fields with no boundaries, so bytes can slide between them. */
class NoBoundaries extends FixedSecretCrypto {
  override tag(domain: string, fields: readonly Uint8Array[]): AuthTag {
    const joined = [utf8Encode(domain), ...fields].flatMap((part) => [...part]);
    return authTagFromBytes(hmacSha256(SECRET, Uint8Array.from(joined)));
  }
  override reopen(): NoBoundaries {
    return new NoBoundaries();
  }
}

class IgnoresDomain extends FixedSecretCrypto {
  override tag(_domain: string, fields: readonly Uint8Array[]): AuthTag {
    return super.tag("fixed", fields);
  }
  override reopen(): IgnoresDomain {
    return new IgnoresDomain();
  }
}

class AcceptsAnything extends FixedSecretCrypto {
  override verify(): boolean {
    return true;
  }
  override reopen(): AcceptsAnything {
    return new AcceptsAnything();
  }
}

/** Compares decoded bytes loosely, so another spelling of the same tag passes. */
class AcceptsRespelledTags extends FixedSecretCrypto {
  override verify(domain: string, fields: readonly Uint8Array[], tag: AuthTag): boolean {
    const expected = this.tag(domain, fields);
    return tag.length === expected.length && tag.slice(0, -1) === expected.slice(0, -1);
  }
  override reopen(): AcceptsRespelledTags {
    return new AcceptsRespelledTags();
  }
}

class LosesGeneration extends FixedSecretCrypto {
  override reopen(): FixedSecretCrypto {
    return new FixedSecretCrypto({ generation: this.generation() + 1 });
  }
}

class LosesSecret extends FixedSecretCrypto {
  override reopen(): FixedSecretCrypto {
    return new FixedSecretCrypto({ secret: utf8Encode("a new random secret") });
  }
}

class WrongHash extends FixedSecretCrypto {
  override hash(bytes: Uint8Array): Uint8Array {
    return sha256(Uint8Array.of(...bytes, 0));
  }
  override reopen(): WrongHash {
    return new WrongHash();
  }
}

const FAULTS: readonly { name: string; make: () => Reopenable; caughtBy: string }[] = [
  {
    name: "joins fields with no boundary",
    make: () => new NoBoundaries(),
    caughtBy: "moving bytes across a field or domain boundary changes the tag",
  },
  {
    name: "ignores the domain",
    make: () => new IgnoresDomain(),
    caughtBy: "verify rejects another domain or other fields",
  },
  {
    name: "accepts every tag",
    make: () => new AcceptsAnything(),
    caughtBy: "verify rejects an altered, respelled or malformed tag",
  },
  {
    name: "accepts another spelling of a tag",
    make: () => new AcceptsRespelledTags(),
    caughtBy: "verify rejects an altered, respelled or malformed tag",
  },
  {
    name: "changes its generation on restart",
    make: () => new LosesGeneration(),
    caughtBy: "the secret and its generation survive restart",
  },
  {
    name: "loses its secret on restart",
    make: () => new LosesSecret(),
    caughtBy: "the secret and its generation survive restart",
  },
  {
    name: "hashes something other than the given bytes",
    make: () => new WrongHash(),
    caughtBy: "hash is SHA-256 of exactly the given bytes",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a port that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => runCryptoPortConformance(harnessOver(fault.make)));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}

test("a tag from a port with another secret decodes to 32 bytes and still fails", () => {
  const port = new FixedSecretCrypto();
  const foreign = new FixedSecretCrypto({ secret: utf8Encode("other") }).tag("d", []);
  assert.equal(base64UrlDecode(foreign)?.length, 32);
  assert.equal(port.verify("d", [], foreign), false);
});
