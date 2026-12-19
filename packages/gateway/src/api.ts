import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { FILE_METHODS, type TgUpdate } from "@adilnouiri/telegram-hub-sdk";
import { sha256Hex, type AppConfig } from "./config.ts";
import { HUB_APP, RateLimitedError, type HubContext } from "./context.ts";
import { addGroupTopic, createGroupLink, groupsStatus, leaveGroup } from "./groups.ts";
import { bearerToken, HttpError, isMultipart, MAX_BODY_BYTES, MAX_UPLOAD_BYTES, readBody, readFormFields, readJsonObject, safeEqual, sendError, sendJson } from "./http.ts";
import { ingest, runEffects } from "./ingest.ts";
import { allowedMethod, appAlert, botStatus, broadcast, broadcastStatus, callMethod, downloadFile, MAX_PHOTO_BYTES } from "./outbound.ts";
import { closePrompt, createPrompt, getPrompt, updatePrompt } from "./prompts.ts";
import type { JobStatus } from "./store.ts";
import { TelegramError, TelegramNetworkError } from "./telegram.ts";

export interface AdminActions {
  botsStatus(): Promise<unknown>;
  setWebhook(bot: string): Promise<unknown>;
  deleteWebhook(bot: string, dropPending: boolean): Promise<unknown>;
  syncCommands(bot: string): Promise<unknown>;
  metrics(): unknown;
}

const WEBHOOK_SECRET_HEADER = "x-telegram-bot-api-secret-token";
/** Twice the 5-minute webhook check in hub.ts, so that one failed check alone never turns /healthz red. */
const BOT_API_FAILURE_LIMIT_MS = 10 * 60_000;
const ALERT_FAILURE_WINDOW_MS = 24 * 3600_000;

function authenticateApp(ctx: HubContext, req: IncomingMessage): AppConfig {
  const key = bearerToken(req);
  if (!key) throw new HttpError(401, "missing Authorization: Bearer <app key>");
  const hash = Buffer.from(sha256Hex(key), "hex");
  let found: AppConfig | undefined;
  // Compare against every app so the time taken does not reveal which app matched.
  for (const app of ctx.config.apps.values()) for (const keyHash of app.keyHashes) if (timingSafeEqual(keyHash, hash)) found = app;
  if (!found) throw new HttpError(401, "invalid app key");
  return found;
}

function botForApp(ctx: HubContext, app: AppConfig, bot: string): string {
  if (!ctx.bots.has(bot)) throw new HttpError(404, `unknown bot ${bot}`);
  if (!app.bots.includes(bot)) throw new HttpError(403, `app "${app.name}" may not use bot ${bot}`);
  return bot;
}

function authenticateAdmin(ctx: HubContext, req: IncomingMessage): void {
  if (!ctx.config.adminKey) throw new HttpError(404, "admin API disabled (HUB_ADMIN_KEY is not set)");
  const key = bearerToken(req);
  if (!key || !safeEqual(key, ctx.config.adminKey)) throw new HttpError(401, "invalid admin key");
}

async function handleWebhook(ctx: HubContext, req: IncomingMessage, res: ServerResponse, botName: string): Promise<void> {
  const bot = ctx.bots.get(botName);
  if (!bot || bot.config.transport !== "webhook") throw new HttpError(404, "not found");
  const given = req.headers[WEBHOOK_SECRET_HEADER];
  if (typeof given !== "string" || !safeEqual(given, bot.config.webhookSecret)) {
    ctx.log.warn("webhook call with a wrong secret token", { bot: botName, ip: req.socket.remoteAddress });
    throw new HttpError(401, "unauthorized");
  }
  const body = await readBody(req);
  let update: TgUpdate;
  try {
    update = JSON.parse(body.toString("utf8")) as TgUpdate;
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
  if (!Number.isSafeInteger(update?.update_id)) throw new HttpError(400, "not a Telegram update");
  // Answer only after the update is committed (a storage failure leaves it unacknowledged, so
  // Telegram redelivers it), but before the follow-up Telegram calls, so a slow Bot API never delays the webhook.
  const effects = ingest(ctx, botName, update);
  sendJson(res, 200, { ok: true });
  if (effects.length === 0) return;
  const running: Promise<void> = runEffects(effects)
    .catch((error: unknown) => ctx.log.error("update follow-up failed", { bot: botName, error }))
    .finally(() => ctx.background.delete(running));
  ctx.background.add(running);
}

function parseTarget(req: IncomingMessage): { url: URL; parts: string[] } {
  try {
    const url = new URL(req.url ?? "/", "http://hub.invalid");
    return { url, parts: url.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part)) };
  } catch {
    throw new HttpError(404, "not found");
  }
}

async function handleV1(ctx: HubContext, req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<void> {
  const app = authenticateApp(ctx, req);
  const method = req.method ?? "GET";
  const [, resource, id, action, extra] = parts;
  if (resource === "bots" && id) {
    const bot = botForApp(ctx, app, id);
    if (action === "files" && extra && method === "GET") return downloadFile(ctx, bot, extra, res);
    if (action === "status" && method === "GET" && parts.length === 4) return sendJson(res, 200, { ok: true, result: await botStatus(ctx, app.name, bot) });
    if (method !== "POST" || !action || parts.length !== 4) throw new HttpError(404, "not found");
    if (isMultipart(req) && FILE_METHODS.has(allowedMethod(ctx.config, action) ?? "")) {
      // The form becomes an object like a JSON body: the same checks apply, and Telegram receives the checked fields, never the raw body.
      return sendJson(res, 200, { ok: true, ...(await callMethod(ctx, app.name, bot, action, await readFormFields(req, MAX_UPLOAD_BYTES))) });
    }
    const body = await readJsonObject(req);
    if (action === "prompts") return sendJson(res, 200, { ok: true, result: await createPrompt(ctx, app.name, bot, body) });
    if (action === "broadcasts") return sendJson(res, 200, { ok: true, result: broadcast(ctx, app.name, bot, body) });
    return sendJson(res, 200, { ok: true, ...(await callMethod(ctx, app.name, bot, action, body)) });
  }
  if (resource === "prompts" && id) {
    if (method === "GET" && !action) return sendJson(res, 200, { ok: true, result: getPrompt(ctx, app.name, id) });
    if (method === "PATCH" && !action) return sendJson(res, 200, { ok: true, result: await updatePrompt(ctx, app.name, id, await readJsonObject(req)) });
    if (method === "POST" && action === "close") return sendJson(res, 200, { ok: true, result: await closePrompt(ctx, app.name, id, await readJsonObject(req)) });
  }
  if (resource === "broadcasts" && id && method === "GET" && !action) {
    return sendJson(res, 200, { ok: true, result: broadcastStatus(ctx, app.name, id) });
  }
  if (resource === "alerts" && !id && method === "POST") {
    // The form's text fields and headers come on top of the photo itself.
    const body = isMultipart(req) ? await readFormFields(req, MAX_PHOTO_BYTES + MAX_BODY_BYTES) : await readJsonObject(req);
    return sendJson(res, 200, { ok: true, result: await appAlert(ctx, app.name, body) });
  }
  throw new HttpError(404, "not found");
}

const JOB_STATUSES = new Set<JobStatus>(["pending", "done", "failed", "dead"]);

/** A job's payload as listed: an uploaded file shows its size, not its megabytes of base64. */
function listedPayload(payload: string): unknown {
  const parsed = JSON.parse(payload) as { upload?: { data: string; bytes?: number } & Record<string, unknown> };
  if (!parsed.upload) return parsed;
  const { data, ...upload } = parsed.upload;
  return { ...parsed, upload: { ...upload, bytes: upload.bytes ?? Buffer.from(data, "base64").length } };
}

async function handleAdmin(ctx: HubContext, admin: AdminActions, req: IncomingMessage, res: ServerResponse, url: URL, parts: string[]): Promise<void> {
  authenticateAdmin(ctx, req);
  const method = req.method ?? "GET";
  const [, resource, id, action, group, groupAction] = parts;
  if (resource === "metrics" && method === "GET") return sendJson(res, 200, { ok: true, result: admin.metrics() });
  if (resource === "groups" && !id && method === "GET") return sendJson(res, 200, { ok: true, result: groupsStatus(ctx) });
  if (resource === "bots" && !id && method === "GET") return sendJson(res, 200, { ok: true, result: await admin.botsStatus() });
  if (resource === "bots" && id) {
    if (!ctx.bots.has(id)) throw new HttpError(404, `unknown bot ${id}`);
    if (action === "webhook" && method === "POST") return sendJson(res, 200, { ok: true, result: await admin.setWebhook(id) });
    if (action === "webhook" && method === "DELETE") {
      return sendJson(res, 200, { ok: true, result: await admin.deleteWebhook(id, url.searchParams.get("drop_pending_updates") === "true") });
    }
    if (action === "commands" && method === "POST") return sendJson(res, 200, { ok: true, result: await admin.syncCommands(id) });
    if (action === "groups" && group && method === "POST" && parts.length === 6) {
      if (groupAction === "link") return sendJson(res, 200, { ok: true, result: await createGroupLink(ctx, id, group, (await readJsonObject(req)).admin) });
      if (groupAction === "leave") return sendJson(res, 200, { ok: true, result: await leaveGroup(ctx, id, group) });
      if (groupAction === "topic") return sendJson(res, 200, { ok: true, result: await addGroupTopic(ctx, id, group, (await readJsonObject(req)).name) });
    }
  }
  if (resource === "jobs" && !id && method === "GET") {
    const status = (url.searchParams.get("status") ?? "dead") as JobStatus;
    if (!JOB_STATUSES.has(status)) throw new HttpError(400, "status must be pending, done, failed or dead");
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 50) || 50, 500);
    const appFilter = url.searchParams.get("app") ?? undefined;
    const withPayload = url.searchParams.get("payload") === "true";
    const jobs = ctx.store.listJobs({ status, limit, ...(appFilter ? { app: appFilter } : {}) }).map((job) => ({
      id: job.id,
      kind: job.kind,
      app: job.app,
      bot: job.bot,
      status: job.status,
      attempts: job.attempts,
      lastError: job.last_error,
      nextAt: new Date(job.next_at).toISOString(),
      createdAt: new Date(job.created_at).toISOString(),
      ...(withPayload ? { payload: listedPayload(job.payload) } : {}),
    }));
    return sendJson(res, 200, { ok: true, result: { counts: ctx.store.jobCounts(), jobs } });
  }
  if (resource === "jobs" && id === "replay" && method === "POST") {
    const body = await readJsonObject(req);
    const filter: { id?: number; app?: string } = {};
    if (typeof body.id === "number") filter.id = body.id;
    if (typeof body.app === "string") filter.app = body.app;
    const replayed = ctx.store.replayDead(ctx.now(), filter);
    ctx.kickQueue();
    return sendJson(res, 200, { ok: true, result: { replayed } });
  }
  throw new HttpError(404, "not found");
}

/** Builds the node:http request handler for every hub endpoint. */
export function createRequestHandler(ctx: HubContext, admin: AdminActions) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let path = req.url;
    try {
      const { url, parts } = parseTarget(req);
      path = url.pathname;
      if (url.pathname === "/healthz" && req.method === "GET") {
        ctx.store.getValue("health");
        const now = ctx.now();
        const limit = now - BOT_API_FAILURE_LIMIT_MS;
        const failing = [...ctx.bots.values()].filter((bot) => bot.apiFailingSince !== undefined && bot.apiFailingSince <= limit).length;
        const reasons: string[] = [];
        if (failing > 0) reasons.push(`Bot API calls have failed for ${BOT_API_FAILURE_LIMIT_MS / 60_000} minutes or more for ${failing} bot(s)`);
        // The alert chat cannot report its own failures, so an external monitor has to see them here.
        const lostAlerts = ctx.store.failuresSinceLastSuccess(HUB_APP, now - ALERT_FAILURE_WINDOW_MS);
        if (lostAlerts > 0) reasons.push(`${lostAlerts} message(s) to the alert chat failed or were dead-lettered in the last ${ALERT_FAILURE_WINDOW_MS / 3600_000} hours, and none was delivered after them`);
        if (reasons.length > 0) return sendJson(res, 503, { ok: false, description: reasons.join("; ") });
        return sendJson(res, 200, { ok: true });
      }
      if (parts[0] === "telegram" && parts[2] === "webhook" && parts.length === 3 && req.method === "POST") {
        return await handleWebhook(ctx, req, res, parts[1]!);
      }
      if (parts[0] === "v1") return await handleV1(ctx, req, res, parts);
      if (parts[0] === "admin") return await handleAdmin(ctx, admin, req, res, url, parts);
      throw new HttpError(404, "not found");
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) return sendError(res, error.status, error.message, error.retryAfter);
      if (error instanceof RateLimitedError) return sendError(res, 429, "rate limited by the hub to respect Telegram limits", error.retryAfterSeconds);
      if (error instanceof TelegramError) {
        const status = error.errorCode >= 400 && error.errorCode < 500 ? error.errorCode : 502;
        return sendError(res, status, `Telegram: ${error.description}`, error.retryAfter);
      }
      if (error instanceof TelegramNetworkError) return sendError(res, 504, error.message);
      ctx.log.error("request failed", { method: req.method, path, error });
      return sendError(res, 500, "internal error");
    }
  };
}
