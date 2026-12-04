import type { ReconcileOffer } from "./operations.js";
import type { SequencedEnvelope, SequencedRequest } from "./requests.js";
import type {
  ColdStartBeginResponse,
  ConfirmHeldResponse,
  ManifestPage,
  ManifestSnapshotExpired,
  OfferResponse,
  PullPage,
  PushResponse,
  Rejection,
  ReportResponse,
} from "./responses.js";
import type {
  CapabilitiesRequest,
  DownloadNotHeldResponse,
  DownloadResponse,
  TransferRequest,
  UploadChunkResponse,
  UploadStatusResponse,
} from "./transfer.js";

/** Every request a server can receive. */
export type Request = SequencedRequest | TransferRequest | CapabilitiesRequest;

/** Every response that extends `ResponseBase`. Capabilities and hints have their own shapes. */
export type Response =
  | PushResponse
  | OfferResponse
  | ReportResponse
  | ConfirmHeldResponse
  | PullPage
  | ManifestPage
  | ManifestSnapshotExpired
  | ColdStartBeginResponse
  | Rejection
  | UploadStatusResponse
  | UploadChunkResponse
  | DownloadResponse
  | DownloadNotHeldResponse;

export type { ReconcileOffer, SequencedEnvelope };
