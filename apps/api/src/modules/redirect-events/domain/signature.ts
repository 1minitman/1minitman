import { createHash, createHmac } from 'node:crypto';
import { constantTimeEqual } from '../../../platform/webhooks/vendor';

// TRX-639 (P-0852, refining TRX-021's "edge secret"): how the website edge signs a batch of
// redirect counts, and how the API checks it. The edge sends
//   x-edge-timestamp: <unix seconds>
//   x-edge-signature: sha256=<lower-case hex HMAC-SHA256(secret, "<timestamp>." + raw body bytes)>
// The API checks both over the raw bytes, in constant time, before it parses anything; a timestamp
// more than 300 seconds from its clock (either way) is refused, which bounds a replay.

/** TRX-639: how far the edge's timestamp may be from the API clock, either way. */
export const SIGNATURE_WINDOW_SECONDS = 300;

const TIMESTAMP = /^[0-9]{1,12}$/;
const SIGNATURE = /^sha256=[0-9a-f]{64}$/;

/** The signature header's value for a body signed at `timestamp` (the edge's recipe; tests). */
export const signRedirectBatch = (secret: string, timestamp: string, rawBody: Uint8Array): string =>
  `sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')}`;

/**
 * P-1038 (TRX-814, L4): the batch's identity for the replay check, the SHA-256 (hex) of exactly
 * the signed material, `"<timestamp>." + raw body`. A replay inside the window, or the edge's own
 * retry of the same request, has the same hash and is counted once; a batch signed again at
 * another second is a new batch.
 */
export const redirectBatchHash = (timestamp: string, rawBody: Uint8Array): string =>
  createHash('sha256').update(`${timestamp}.`).update(rawBody).digest('hex');

/**
 * True only for a well-formed timestamp within the window of `nowSeconds` and a signature that
 * matches the raw bytes. Never throws.
 */
export const verifyRedirectBatch = (input: {
  secret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: Uint8Array;
  nowSeconds: number;
}): boolean => {
  const { secret, timestamp, signature, rawBody, nowSeconds } = input;
  if (!secret || !timestamp || !signature) return false;
  if (!TIMESTAMP.test(timestamp) || !SIGNATURE.test(signature)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS) return false;
  return constantTimeEqual(signRedirectBatch(secret, timestamp, rawBody), signature);
};
