import type * as SentryNode from "@sentry/node";

// Values that never reach Sentry: credentials, message content, and the people and chats involved.
const PRIVATE_KEY = /token|secret|key|authorization|password|cookie|chat|user|from|phone|^text$|^caption$/i;
// A supergroup or channel id ("-100" and its digits) can sit inside a Telegram error text.
const CHAT_ID_PATTERN = /-100\d{6,}/g;
// A Bot API URL carries the token in its path ("/bot<id>:<secret>/"), where "\b" in the
// logger's token pattern cannot see where the token starts.
const URL_TOKEN_PATTERN = /(\/bot)\d+:[^/?#\s]+/g;

export interface ErrorReporter {
  /** Sends a logged error, with the Error found in its `error` field when there is one. */
  capture(message: string, fields?: Record<string, unknown>): void;
  /** Waits until the pending events are sent; call it before the process exits. */
  flush(timeoutMs: number): Promise<boolean>;
}

/**
 * Starts Sentry when `SENTRY_DSN` is set; without it, the SDK is not even loaded, nothing is sent
 * and the result is undefined.
 * `scrub` is the logger's, so the bot tokens and secrets the hub registered are removed too.
 */
export async function startErrorReporting(env: NodeJS.ProcessEnv, scrub: (text: string) => string): Promise<ErrorReporter | undefined> {
  if (!env.SENTRY_DSN) return undefined;
  const text = (value: string) => scrub(value).replace(URL_TOKEN_PATTERN, "$1[REDACTED]").replace(CHAT_ID_PATTERN, "[CHAT]");
  const Sentry = await import("@sentry/node");
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.RAILWAY_ENVIRONMENT_NAME ?? env.NODE_ENV ?? "development",
    ...(env.RAILWAY_GIT_COMMIT_SHA ? { release: env.RAILWAY_GIT_COMMIT_SHA } : {}),
    // The SDK collects headers, bodies and the stack frames' local variables by default; they hold
    // app keys, bot tokens and messages.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
      databaseQueryData: false,
      queues: false,
    },
    // By default the SDK rewrites the message of a failed fetch in the process itself.
    enhanceFetchErrorMessages: "report-only",
    // Node's own default: an unhandled rejection stops the process, so the platform restarts it.
    integrations: [Sentry.onUnhandledRejectionIntegration({ mode: "strict" })],
    beforeSend: (event) => scrubEvent(event, text),
    beforeBreadcrumb: (breadcrumb) => scrubFields(breadcrumb, text, 0) as SentryNode.Breadcrumb,
  });
  return {
    capture(message, fields) {
      const { error, ...rest } = fields ?? {};
      const extra = { ...rest, log: message, ...(error !== undefined && !(error instanceof Error) ? { error } : {}) };
      if (error instanceof Error) Sentry.captureException(error, { extra });
      else Sentry.captureMessage(message, { level: "error", extra });
    },
    flush: (timeoutMs) => Sentry.flush(timeoutMs),
  };
}

/** Removes from an event what must not leave the hub: secrets, message text, chats and people. */
export function scrubEvent(event: SentryNode.ErrorEvent, text: (value: string) => string): SentryNode.ErrorEvent {
  if (event.message) event.message = text(event.message);
  for (const exception of event.exception?.values ?? []) if (exception.value) exception.value = text(exception.value);
  // A request's headers carry the apps' keys and its body carries messages: keep the method and path.
  if (event.request) event.request = { ...(event.request.method ? { method: event.request.method } : {}), ...(event.request.url ? { url: text(event.request.url.split("?")[0]!) } : {}) };
  delete event.user;
  if (event.extra) event.extra = scrubFields(event.extra, text, 0) as Record<string, unknown>;
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map((breadcrumb) => scrubFields(breadcrumb, text, 0) as SentryNode.Breadcrumb);
  return event;
}

function scrubFields(value: unknown, text: (value: string) => string, depth: number): unknown {
  if (typeof value === "string") return text(value);
  if (value instanceof Error) return text(`${value.name}: ${value.message}`);
  if (typeof value !== "object" || value === null) return value;
  if (depth > 5) return "[TRUNCATED]";
  if (Array.isArray(value)) return value.map((item) => scrubFields(item, text, depth + 1));
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) result[key] = PRIVATE_KEY.test(key) ? "[REDACTED]" : scrubFields(item, text, depth + 1);
  return result;
}
