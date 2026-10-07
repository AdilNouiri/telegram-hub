import { createHmac, timingSafeEqual } from "node:crypto";

/** Header names the gateway sets on every event it delivers to an app. */
export const HEADER_TIMESTAMP = "x-hub-timestamp";
export const HEADER_SIGNATURE = "x-hub-signature";
export const HEADER_EVENT_ID = "x-hub-event-id";
export const HEADER_EVENT_TYPE = "x-hub-event-type";

/** Default accepted clock difference between the gateway and the app, in seconds. */
export const DEFAULT_TOLERANCE_SECONDS = 300;

const SIGNATURE_PREFIX = "v1=";

export class HubSignatureError extends Error {
  override readonly name = "HubSignatureError";
}

function hmacHex(secret: string, timestamp: string, rawBody: string | Uint8Array): string {
  const hmac = createHmac("sha256", secret);
  hmac.update(`${timestamp}.`);
  hmac.update(rawBody);
  return hmac.digest("hex");
}

/** Computes the `x-hub-signature` header value for a body sent at `timestamp` (unix seconds). */
export function signPayload(secret: string, timestamp: number, rawBody: string | Uint8Array): string {
  return SIGNATURE_PREFIX + hmacHex(secret, String(timestamp), rawBody);
}

export interface VerifySignatureInput {
  secret: string;
  timestamp: string | undefined | null;
  signature: string | undefined | null;
  rawBody: string | Uint8Array;
  toleranceSeconds?: number;
  /** Current time in milliseconds; injectable for tests. */
  now?: number;
}

/**
 * Throws HubSignatureError unless the signature matches the body and the timestamp
 * is inside the tolerance window, which bounds how long a captured request can be replayed.
 */
export function verifySignature(input: VerifySignatureInput): void {
  const { secret, timestamp, signature, rawBody } = input;
  if (!secret) throw new HubSignatureError("signing secret is empty");
  if (!timestamp || !/^\d{1,12}$/.test(timestamp)) throw new HubSignatureError("missing or malformed timestamp header");
  if (!signature || !signature.startsWith(SIGNATURE_PREFIX)) throw new HubSignatureError("missing or malformed signature header");
  const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > tolerance) {
    throw new HubSignatureError("timestamp outside the accepted window");
  }
  const expected = Buffer.from(hmacHex(secret, timestamp, rawBody), "hex");
  const given = Buffer.from(signature.slice(SIGNATURE_PREFIX.length), "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new HubSignatureError("signature does not match");
  }
}
