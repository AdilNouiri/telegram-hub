import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export const MAX_BODY_BYTES = 1024 * 1024;
// A bot uploads at most 10 MB for a photo and 50 MB for other files with multipart/form-data
// (https://core.telegram.org/bots/api#sending-files, read on 2026-10-12, Bot API 10.3). The limit covers the file alone.
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** An error with an HTTP status, rendered with the Bot API error shape. */
export class HttpError extends Error {
  override readonly name = "HttpError";
  readonly status: number;
  readonly retryAfter: number | undefined;
  constructor(status: number, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > limit) throw new HttpError(413, "request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req);
  let parsed: unknown;
  try {
    parsed = body.length === 0 ? {} : JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new HttpError(400, "body must be a JSON object");
  return parsed as Record<string, unknown>;
}

export function isMultipart(req: IncomingMessage): boolean {
  return /^multipart\/form-data\b/i.test(req.headers["content-type"] ?? "");
}

/**
 * Reads a multipart/form-data body into an object: text fields as strings, files as File objects.
 * The body may exceed `maxFileBytes` by MAX_BODY_BYTES, the room a JSON body has for the other fields.
 */
export async function readFormFields(req: IncomingMessage, maxFileBytes: number): Promise<Record<string, unknown>> {
  const body = await readBody(req, maxFileBytes + MAX_BODY_BYTES);
  let form: FormData;
  try {
    form = await new Request("http://hub.invalid/", { method: "POST", headers: { "content-type": req.headers["content-type"] ?? "" }, body }).formData();
  } catch {
    throw new HttpError(400, "body is not valid multipart/form-data");
  }
  const fields: Record<string, unknown> = {};
  // A repeated field keeps its last value, as a repeated key does in JSON.
  for (const [key, value] of form) {
    if (value instanceof File && value.size > maxFileBytes) throw new HttpError(413, `${key} must be at most ${maxFileBytes} bytes, Telegram's upload limit`);
    fields[key] = value;
  }
  return fields;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

export function sendError(res: ServerResponse, status: number, description: string, retryAfter?: number): void {
  if (retryAfter !== undefined) res.setHeader("retry-after", String(retryAfter));
  sendJson(res, status, {
    ok: false,
    error_code: status,
    description,
    ...(retryAfter === undefined ? {} : { parameters: { retry_after: retryAfter } }),
  });
}

export function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return undefined;
  return header.slice("Bearer ".length).trim() || undefined;
}

/** Constant-time string comparison; hashing first makes both inputs the same length. */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}
