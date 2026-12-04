/**
 * A passkey in software, for the tests: it makes a key pair, and builds and signs what a browser
 * sends when a passkey is added and when it signs in, byte for byte as the standard says. Each part
 * can be made wrong, so a test can show that the server refuses it.
 *
 * It is written apart from the server's own checks: the only thing it shares with them is the CBOR
 * writer of the library, which the server never uses to write.
 */
import {
  createHash,
  createSign,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

export type Algorithm = "ES256" | "RS256";

/** What may be made wrong, or other than usual, in one answer. */
export interface Twist {
  readonly origin?: string;
  /** The address whose hash is signed. */
  readonly rpId?: string;
  readonly challenge?: string;
  /** `webauthn.create` or `webauthn.get`. */
  readonly type?: string;
  /** False: the person was not checked. */
  readonly verified?: boolean;
  /** False: nobody was there at all. */
  readonly present?: boolean;
  readonly counter?: number;
  /** A password manager may sync it, and does. */
  readonly synced?: boolean;
  /** Signs with a key that is not this passkey's. */
  readonly otherKey?: boolean;
  /** Changes a byte of what was signed, after it was signed. */
  readonly tamper?: boolean;
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const sha256 = (bytes: Uint8Array | string): Buffer => createHash("sha256").update(bytes).digest();
const coordinate = (text: string | undefined): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(text ?? "", "base64url"));

function keyPair(algorithm: Algorithm): { publicKey: KeyObject; privateKey: KeyObject } {
  return algorithm === "ES256"
    ? generateKeyPairSync("ec", { namedCurve: "P-256" })
    : generateKeyPairSync("rsa", { modulusLength: 2048 });
}

export class SoftPasskey {
  readonly algorithm: Algorithm;
  readonly credential = randomBytes(16);
  readonly #keys: { publicKey: KeyObject; privateKey: KeyObject };
  readonly #other: { publicKey: KeyObject; privateKey: KeyObject };
  /** What it signs next, when it counts. 0: it does not count, as a synced passkey. */
  counter: number;
  synced: boolean;
  /** What it was told to call the admin when it was made. */
  userHandle = "";

  constructor(
    algorithm: Algorithm = "ES256",
    options: { counter?: number; synced?: boolean } = {},
  ) {
    this.algorithm = algorithm;
    this.#keys = keyPair(algorithm);
    this.#other = keyPair(algorithm);
    this.counter = options.counter ?? 0;
    this.synced = options.synced ?? true;
  }

  get id(): string {
    return b64(this.credential);
  }

  /** The public key as a passkey gives it: a COSE key. */
  #coseKey(): Uint8Array {
    const jwk = this.#keys.publicKey.export({ format: "jwk" });
    const key =
      this.algorithm === "ES256"
        ? new Map<number, number | Uint8Array<ArrayBuffer>>([
            [1, 2],
            [3, -7],
            [-1, 1],
            [-2, coordinate(jwk.x)],
            [-3, coordinate(jwk.y)],
          ])
        : new Map<number, number | Uint8Array<ArrayBuffer>>([
            [1, 3],
            [3, -257],
            [-1, coordinate(jwk.n)],
            [-2, coordinate(jwk.e)],
          ]);
    return isoCBOR.encode(key);
  }

  #authenticatorData(rpId: string, twist: Twist, attested: Uint8Array | null): Buffer {
    const synced = twist.synced ?? this.synced;
    const flags =
      (twist.present === false ? 0 : 0x01) |
      (twist.verified === false ? 0 : 0x04) |
      (synced ? 0x08 | 0x10 : 0) |
      (attested === null ? 0 : 0x40);
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(twist.counter ?? this.counter);
    return Buffer.concat([
      sha256(twist.rpId ?? rpId),
      Buffer.from([flags]),
      counter,
      ...(attested === null ? [] : [attested]),
    ]);
  }

  #clientData(type: string, challenge: string, origin: string, twist: Twist): Buffer {
    return Buffer.from(
      JSON.stringify({
        type: twist.type ?? type,
        challenge: twist.challenge ?? challenge,
        origin: twist.origin ?? origin,
        crossOrigin: false,
      }),
    );
  }

  /** What a browser sends once this passkey was made for `options`, at the page `origin`. */
  attest(options: Record<string, unknown>, origin: string, twist: Twist = {}): unknown {
    const rp = options.rp as { id: string };
    const user = options.user as { id: string };
    this.userHandle = user.id;
    const length = Buffer.alloc(2);
    length.writeUInt16BE(this.credential.length);
    const attested = Buffer.concat([Buffer.alloc(16), length, this.credential, this.#coseKey()]);
    const authData = this.#authenticatorData(rp.id, twist, attested);
    const attestation = new Map<string, unknown>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", new Uint8Array(authData)],
    ]);
    const clientData = this.#clientData("webauthn.create", `${options.challenge}`, origin, twist);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        attestationObject: b64(isoCBOR.encode(attestation as never)),
        transports: ["internal", "hybrid"],
      },
    };
  }

  /** What a browser sends when this passkey answers the question in `options`. */
  assert(options: Record<string, unknown>, origin: string, twist: Twist = {}): unknown {
    if (this.counter > 0 && twist.counter === undefined) this.counter += 1;
    const authData = this.#authenticatorData(`${options.rpId}`, twist, null);
    const clientData = this.#clientData("webauthn.get", `${options.challenge}`, origin, twist);
    const signed = Buffer.concat([authData, sha256(clientData)]);
    const key = twist.otherKey === true ? this.#other.privateKey : this.#keys.privateKey;
    const signature = createSign("sha256").update(signed).sign(key);
    if (twist.tamper === true) authData.writeUInt8(authData.readUInt8(36) ^ 1, 36);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        authenticatorData: b64(authData),
        signature: b64(signature),
        userHandle: this.userHandle,
      },
    };
  }
}
