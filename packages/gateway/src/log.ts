export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE_KEY = /token|secret|key|authorization|password|^text$|^caption$/i;
// Bot tokens look like "<digits>:<35+ url-safe chars>"; catch them even when they were not registered.
const BOT_TOKEN_PATTERN = /\b\d{5,}:[A-Za-z0-9_-]{30,}\b/g;

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  /** Registers a secret value that must never appear in output. */
  addSecret(value: string): void;
  /** Replaces bot tokens and registered secrets in a text. */
  scrub(text: string): string;
}

/**
 * `onError` receives every error entry with its fields as they were logged, before cleaning, so
 * an error reporter keeps the stack trace; it must scrub what it sends.
 */
export function createLogger(
  level: LogLevel = "info",
  write: (line: string) => void = (line) => process.stdout.write(line + "\n"),
  onError?: (message: string, fields?: Record<string, unknown>) => void,
): Logger {
  const minimum = LEVELS[level] ?? LEVELS.info;
  const secrets = new Set<string>();

  function scrub(text: string): string {
    let result = text.replace(BOT_TOKEN_PATTERN, "[REDACTED]");
    for (const secret of secrets) if (result.includes(secret)) result = result.split(secret).join("[REDACTED]");
    return result;
  }

  function clean(value: unknown, depth: number): unknown {
    if (typeof value === "string") return scrub(value);
    if (value instanceof Error) return scrub(`${value.name}: ${value.message}`);
    if (typeof value !== "object" || value === null) return value;
    if (depth > 4) return "[TRUNCATED]";
    if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) result[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : clean(item, depth + 1);
    return result;
  }

  function emit(entryLevel: LogLevel, message: string, fields?: Record<string, unknown>): void {
    if (LEVELS[entryLevel] < minimum) return;
    const entry = { time: new Date().toISOString(), level: entryLevel, msg: scrub(message), ...(fields ? (clean(fields, 0) as object) : {}) };
    write(JSON.stringify(entry));
    if (entryLevel === "error") onError?.(message, fields);
  }

  return {
    debug: (message, fields) => emit("debug", message, fields),
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
    addSecret(value) {
      if (value.length >= 8) secrets.add(value);
    },
    scrub,
  };
}
