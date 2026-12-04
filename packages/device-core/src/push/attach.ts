/**
 * Contents inside a push, for the driver (`PushRequest.contents`).
 *
 * The machine names the staged contents a push may carry (`attach` of its `send` effect) and never
 * holds their bytes. As the request leaves, the driver reads each from the device's store, where the
 * bytes were frozen with the queue item (FR-019), and puts it inside the request. Content that is no
 * longer staged is left out. Whatever is left out, for any reason, is answered `content-missing` by
 * the server and uploaded as before, so attaching can only save requests and never changes a result.
 */
import type {
  ContentHash,
  InlineContent,
  MaybePromise,
  SequencedRequest,
} from "@obsidockd/protocol";
import { base64Encode } from "../base64.js";

/** The request as it leaves: the push with the named staged contents inside it, or as it was. */
export async function withAttachedContents(
  effect: { readonly request: SequencedRequest; readonly attach?: readonly ContentHash[] },
  readStaged: (hash: ContentHash) => MaybePromise<Uint8Array | null>,
): Promise<SequencedRequest> {
  const { request, attach } = effect;
  if (request.kind !== "push" || attach === undefined || attach.length === 0) return request;
  const contents: InlineContent[] = [];
  for (const hash of attach) {
    const bytes = await readStaged(hash);
    if (bytes !== null) contents.push({ hash, bytes: base64Encode(bytes) });
  }
  return contents.length === 0 ? request : { ...request, contents };
}
