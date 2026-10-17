#!/usr/bin/env node
import { ConfigError, loadConfig, parseConfig } from "./config.ts";
import { createHub } from "./hub.ts";
import { createLogger, type LogLevel } from "./log.ts";
import { startErrorReporting, type ErrorReporter } from "./sentry.ts";

const env = process.env;
let errors: ErrorReporter | undefined;
const log = createLogger((env.HUB_LOG_LEVEL as LogLevel | undefined) ?? "info", undefined, (message, fields) => errors?.capture(message, fields));
try {
  errors = await startErrorReporting(env, log.scrub);
} catch (error) {
  log.error("error reporting failed to start; the hub keeps running without Sentry", { error });
}

function parseInline(text: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError([`HUB_CONFIG_JSON is not valid JSON: ${(error as Error).message}`]);
  }
  return parseConfig(raw, env);
}

try {
  // The configuration holds no secret (only hashes and variable names), so platforms without
  // a writable file system can pass it inline in HUB_CONFIG_JSON.
  const config = env.HUB_CONFIG_JSON ? parseInline(env.HUB_CONFIG_JSON) : loadConfig(env.HUB_CONFIG ?? "hub.config.json", env);
  const hub = createHub(config, {
    dbPath: env.HUB_DB_PATH ?? "data/hub.sqlite",
    logger: log,
    ...(env.HUB_TELEGRAM_API_URL ? { telegramApiUrl: env.HUB_TELEGRAM_API_URL } : {}),
  });
  // PORT is what Railway and similar platforms inject.
  const port = Number(env.HUB_PORT ?? env.PORT ?? 8080);
  await hub.listen(port, env.HUB_HOST ?? "0.0.0.0");
  log.info("telegram-hub listening", { port, bots: [...config.bots.keys()], apps: [...config.apps.keys()] });
  // Installed before hub.start(): a signal that arrives while the bots start must stop the hub, not kill the process.
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { signal });
    hub.stop().then(
      () => process.exit(0),
      async (error: unknown) => {
        log.error("shutdown failed", { error });
        await errors?.flush(2000);
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await hub.start();
} catch (error) {
  if (error instanceof ConfigError) log.error(error.message);
  else log.error("startup failed", { error });
  // process.exit drops the events still queued, so the startup error would never reach Sentry.
  await errors?.flush(2000);
  process.exit(1);
}
