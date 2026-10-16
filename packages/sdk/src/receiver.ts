import type { IncomingMessage, ServerResponse } from "node:http";
import { HEADER_SIGNATURE, HEADER_TIMESTAMP, HubSignatureError, verifySignature } from "./signature.ts";
import type { HubEvent } from "./types.ts";

export interface ReceiverOptions {
  /** The app's signing secret; during a rotation, the new and the old one. */
  signingSecret: string | string[];
  toleranceSeconds?: number;
}

export type HeadersLike = Headers | Record<string, string | string[] | undefined>;

export type EventHandler = (event: HubEvent) => unknown | Promise<unknown>;

const MAX_BODY_BYTES = 1024 * 1024;
const EVENT_TYPES = new Set(["message", "command", "callback", "answer", "member"]);

export class HubEventParseError extends Error {
  override readonly name = "HubEventParseError";
}

// A record's names are matched without regard to case, as some platforms keep the sender's case.
// A name present in two cases is a repeated header: like a list, its first value is used.
function header(headers: HeadersLike, name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name) ?? undefined;
  const record = headers as Record<string, string | string[] | undefined>;
  return Object.keys(record)
    .filter((key) => key.toLowerCase() === name)
    .flatMap((key) => record[key] ?? [])[0];
}

/**
 * Verifies the gateway signature over the raw body, then parses the event.
 * Pass the body exactly as received: re-serialising parsed JSON breaks the signature.
 */
export function verifyAndParse(options: ReceiverOptions, headers: HeadersLike, rawBody: string | Uint8Array): HubEvent {
  const secrets = Array.isArray(options.signingSecret) ? options.signingSecret : [options.signingSecret];
  if (secrets.length === 0) throw new HubSignatureError("no signing secret configured");
  let lastError: unknown;
  const verified = secrets.some((secret) => {
    try {
      verifySignature({
        secret,
        timestamp: header(headers, HEADER_TIMESTAMP),
        signature: header(headers, HEADER_SIGNATURE),
        rawBody,
        ...(options.toleranceSeconds === undefined ? {} : { toleranceSeconds: options.toleranceSeconds }),
      });
      return true;
    } catch (error) {
      lastError = error;
      return false;
    }
  });
  if (!verified) throw lastError;
  const text = typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HubEventParseError("body is not valid JSON");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { id?: unknown }).id !== "string" ||
    !EVENT_TYPES.has((parsed as { type?: unknown }).type as string)
  ) {
    throw new HubEventParseError("body is not a hub event");
  }
  return parsed as HubEvent;
}

function statusFor(error: unknown): number {
  if (error instanceof HubSignatureError) return 401;
  if (error instanceof HubEventParseError) return 400;
  return 500;
}

async function readNodeBody(req: IncomingMessage & { body?: unknown }): Promise<Uint8Array | string> {
  // Express with express.raw() (or a similar middleware) already consumed the stream.
  if (req.body instanceof Uint8Array || typeof req.body === "string") return req.body;
  if (req.body !== undefined && req.readableEnded) {
    throw new Error("the request body was already parsed; mount the handler with a raw body parser such as express.raw({ type: 'application/json' })");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HubEventParseError("body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Handler for node:http and Express-style servers. Answers 200 once `onEvent` resolves,
 * 401 on a bad signature, and 500 when `onEvent` throws so the gateway retries later.
 */
export function nodeHandler(options: ReceiverOptions, onEvent: EventHandler) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let status = 200;
    try {
      const body = await readNodeBody(req);
      await onEvent(verifyAndParse(options, req.headers, body));
    } catch (error) {
      status = statusFor(error);
      if (status === 500) console.error("telegram-hub event handler failed:", error);
    }
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: status === 200 }));
  };
}

/** Express-style adapter; identical to nodeHandler, named for readability at the mount site. */
export const expressHandler = nodeHandler;

// The delivery address is public and the signature is checked only after the body is read, so the
// reading stops at the limit instead of holding whatever a sender streams.
async function readFetchBody(request: Request): Promise<Uint8Array> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw new HubEventParseError("body too large");
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new HubEventParseError("body too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Handler for fetch-style runtimes and frameworks: `(request: Request) => Promise<Response>`. */
export function fetchHandler(options: ReceiverOptions, onEvent: EventHandler) {
  return async (request: Request): Promise<Response> => {
    let status = 200;
    try {
      const body = await readFetchBody(request);
      await onEvent(verifyAndParse(options, request.headers, body));
    } catch (error) {
      status = statusFor(error);
      if (status === 500) console.error("telegram-hub event handler failed:", error);
    }
    return Response.json({ ok: status === 200 }, { status });
  };
}
