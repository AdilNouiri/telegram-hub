import { FILE_METHODS } from "@adilnouiri/telegram-hub-sdk";

/** Error returned by the Bot API (`ok: false`). https://core.telegram.org/bots/api#making-requests */
export class TelegramError extends Error {
  override readonly name = "TelegramError";
  readonly errorCode: number;
  readonly description: string;
  readonly retryAfter: number | undefined;
  constructor(method: string, errorCode: number, description: string, retryAfter?: number) {
    super(`${method} failed (${errorCode}): ${description}`);
    this.errorCode = errorCode;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

/** The request never produced a Bot API answer (network failure, timeout, non-JSON response). */
export class TelegramNetworkError extends Error {
  override readonly name = "TelegramNetworkError";
}

export interface TelegramClient {
  call<T = unknown>(method: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<T>;
  /** Fetches a file by the file_path returned by getFile. */
  fetchFile(filePath: string): Promise<Response>;
}

/** A JSON body, or multipart/form-data when a parameter is a file; in a form, Telegram takes objects as JSON strings. */
function requestBody(params: Record<string, unknown>): { headers?: Record<string, string>; body: string | FormData } {
  if (!Object.values(params).some((value) => value instanceof Blob)) return { headers: { "content-type": "application/json" }, body: JSON.stringify(params) };
  const form = new FormData();
  for (const [key, value] of Object.entries(params)) form.append(key, value instanceof Blob || typeof value === "string" ? value : JSON.stringify(value));
  return { body: form };
}

export function createTelegramClient(token: string, apiBase: string, fetchImpl: typeof fetch = fetch, timeoutMs = 30_000, fileTimeoutMs = 60_000): TelegramClient {
  const base = apiBase.replace(/\/+$/, "");
  return {
    async call<T>(method: string, params: Record<string, unknown> = {}, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
      // Each call releases its timer and its listener on the caller's signal when it ends,
      // so nothing stays attached to the long-lived polling signal between calls.
      const controller = new AbortController();
      const timeout = options.timeoutMs ?? (FILE_METHODS.has(method) ? fileTimeoutMs : timeoutMs);
      const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeout);
      const onAbort = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      let response: Response;
      let body: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } };
      try {
        try {
          response = await fetchImpl(`${base}/bot${token}/${method}`, { method: "POST", ...requestBody(params), signal: controller.signal });
        } catch (error) {
          // Never forward the original message: it can contain the request URL, hence the token.
          const reason = (error as { name?: string }).name === "TimeoutError" ? "timeout" : ((error as { cause?: { code?: string } }).cause?.code ?? (error as Error).name);
          throw new TelegramNetworkError(`${method}: network error (${reason})`);
        }
        try {
          body = (await response.json()) as typeof body;
        } catch {
          throw new TelegramNetworkError(`${method}: non-JSON response (HTTP ${response.status})`);
        }
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      }
      if (!body.ok) {
        throw new TelegramError(method, body.error_code ?? response.status, body.description ?? "unknown error", body.parameters?.retry_after);
      }
      return body.result as T;
    },
    async fetchFile(filePath: string): Promise<Response> {
      try {
        return await fetchImpl(`${base}/file/bot${token}/${filePath}`, { signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        throw new TelegramNetworkError(`file download: network error (${(error as Error).name})`);
      }
    },
  };
}
