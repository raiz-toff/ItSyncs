import { type ContentHash, type ContentHasher, sha256ContentHash } from "@obsidockd/protocol";

/** The `ContentHasher` double, over the pure `sha256` function of `protocol`. */
export class Sha256ContentHasher implements ContentHasher {
  hash(bytes: Uint8Array): ContentHash {
    return sha256ContentHash(bytes);
  }
}
