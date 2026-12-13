import { HEADER_EVENT_ID, HEADER_EVENT_TYPE, HEADER_SIGNATURE, HEADER_TIMESTAMP, signPayload } from "@adilnouiri/telegram-hub-sdk";
import { callTelegram, HUB_APP, RateLimitedError, raiseAlert, type HubContext, type SendJobPayload } from "./context.ts";
import type { JobRow } from "./store.ts";
import { TelegramError } from "./telegram.ts";

const CONCURRENCY = 8;
const IDLE_POLL_MS = 1_000;

/** Delay before retry number `attempt` (1-based): exponential, capped, with ±20% jitter. */
export function backoffMs(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const delay = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(delay * (0.8 + 0.4 * random()));
}

/** Records the message ids a send produced, so replies to them route back to the app. */
export function recordSentMessages(ctx: HubContext, bot: string, app: string, result: unknown): void {
  const messages = Array.isArray(result) ? result : [result];
  for (const message of messages) {
    const candidate = message as { message_id?: unknown; chat?: { id?: unknown } } | null;
    if (typeof candidate?.message_id === "number" && typeof candidate.chat?.id === "number") {
      ctx.store.recordSent(bot, candidate.chat.id, candidate.message_id, app, ctx.now());
    }
  }
}

/**
 * Persistent job queue. "deliver" jobs POST a signed event to an app; "send" jobs call the
 * Bot API (broadcasts, alerts). Jobs sharing an order key run one at a time, in id order.
 */
export class Queue {
  private readonly ctx: HubContext;
  private readonly inFlight = new Map<number, Promise<void>>();
  private readonly busyOrderKeys = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(ctx: HubContext) {
    this.ctx = ctx;
  }

  start(): void {
    this.running = true;
    this.kick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await Promise.allSettled(this.inFlight.values());
  }

  kick(): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), 0);
  }

  private tick(): void {
    this.timer = undefined;
    if (!this.running) return;
    this.startDueJobs();
    const next = this.ctx.store.nextDueAt();
    const delay = next === undefined ? IDLE_POLL_MS : Math.min(IDLE_POLL_MS, Math.max(10, next - this.ctx.now()));
    this.timer = setTimeout(() => this.tick(), delay);
  }

  private startDueJobs(): Promise<void>[] {
    const started: Promise<void>[] = [];
    if (this.inFlight.size >= CONCURRENCY) return started;
    for (const job of this.ctx.store.dueJobs(this.ctx.now(), CONCURRENCY * 4)) {
      if (this.inFlight.size >= CONCURRENCY) break;
      if (this.inFlight.has(job.id) || (job.order_key && this.busyOrderKeys.has(job.order_key))) continue;
      if (job.order_key) this.busyOrderKeys.add(job.order_key);
      const run = this.run(job).finally(() => {
        this.inFlight.delete(job.id);
        if (job.order_key) this.busyOrderKeys.delete(job.order_key);
        this.kick();
      });
      this.inFlight.set(job.id, run);
      started.push(run);
    }
    return started;
  }

  /** Runs every job due now, then the jobs that became due because of it; for tests and the CLI. */
  async drain(): Promise<number> {
    let total = 0;
    for (;;) {
      const started = this.startDueJobs();
      if (started.length === 0 && this.inFlight.size === 0) return total;
      total += started.length;
      await Promise.allSettled([...this.inFlight.values()]);
    }
  }

  private async run(job: JobRow): Promise<void> {
    try {
      if (job.kind === "deliver") await this.deliver(job);
      else await this.send(job);
    } catch (error) {
      this.ctx.log.error("job crashed", { job: job.id, error });
      this.retryOrDie(job, `internal error: ${(error as Error).message}`);
    }
  }

  private retryOrDie(job: JobRow, error: string): void {
    const { options } = this.ctx.config;
    const now = this.ctx.now();
    const attempts = job.attempts + 1;
    if (attempts >= options.maxDeliveryAttempts) {
      this.ctx.store.finishJob(job.id, "dead", now, { error });
      // A lost hub alert has no other channel left, so it is an error, which also goes to Sentry.
      const logFailure = job.app === HUB_APP ? this.ctx.log.error : this.ctx.log.warn;
      logFailure("job dead-lettered", { job: job.id, kind: job.kind, app: job.app, bot: job.bot, attempts, error });
      if (job.app !== HUB_APP) raiseAlert(this.ctx, `dead:${job.kind}:${job.app}`, `${job.kind} job ${job.id} for app "${job.app}" dead-lettered after ${attempts} attempts: ${error}`);
      return;
    }
    const delay = backoffMs(attempts, options.retryBaseMs, options.retryMaxMs);
    this.ctx.store.rescheduleJob(job.id, now + delay, error, now, true);
    this.ctx.log.info("job retry scheduled", { job: job.id, kind: job.kind, app: job.app, attempts, delayMs: delay, error });
  }

  private async deliver(job: JobRow): Promise<void> {
    const app = this.ctx.config.apps.get(job.app);
    if (!app?.deliveryUrl || !app.signingSecret) {
      this.ctx.store.finishJob(job.id, "dead", this.ctx.now(), { error: "app has no delivery URL in the current configuration" });
      return;
    }
    const event = JSON.parse(job.payload) as { id: string; type: string };
    const timestamp = Math.floor(this.ctx.now() / 1000);
    let error: string;
    try {
      const response = await this.ctx.fetch(app.deliveryUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HEADER_TIMESTAMP]: String(timestamp),
          [HEADER_SIGNATURE]: signPayload(app.signingSecret, timestamp, job.payload),
          [HEADER_EVENT_ID]: event.id,
          [HEADER_EVENT_TYPE]: event.type,
        },
        body: job.payload,
        signal: AbortSignal.timeout(this.ctx.config.options.deliveryTimeoutMs),
      });
      await response.body?.cancel();
      if (response.ok) {
        this.ctx.store.finishJob(job.id, "done", this.ctx.now());
        this.ctx.metrics.deliveriesSucceeded++;
        return;
      }
      error = `app answered HTTP ${response.status}`;
    } catch (failure) {
      error = `delivery failed: ${(failure as Error).name === "TimeoutError" ? "timeout" : ((failure as { cause?: { code?: string } }).cause?.code ?? (failure as Error).message)}`;
    }
    this.ctx.metrics.deliveriesFailed++;
    this.retryOrDie(job, error);
  }

  private async send(job: JobRow): Promise<void> {
    const { method, params, upload, fallback } = JSON.parse(job.payload) as SendJobPayload;
    if (upload) params[upload.field] = new File([Buffer.from(upload.data, "base64")], upload.filename, { type: upload.type });
    const now = () => this.ctx.now();
    try {
      const result = await callTelegram(this.ctx, job.bot, method, params).catch((error: unknown) => {
        if (!fallback || !(error instanceof TelegramError) || error.errorCode === 429 || error.errorCode < 400 || error.errorCode >= 500) throw error;
        this.ctx.log.warn("send refused, sending its fallback", { job: job.id, app: job.app, bot: job.bot, method, error: error.description });
        const text = `${String(fallback.params.text)}\n(${method} refused by Telegram: ${error.description})`;
        return callTelegram(this.ctx, job.bot, fallback.method, { ...fallback.params, text: text.slice(0, 4096) });
      });
      recordSentMessages(this.ctx, job.bot, job.app, result);
      const messageId = (result as { message_id?: number } | null)?.message_id;
      this.ctx.store.finishJob(job.id, "done", now(), { result: messageId === undefined ? {} : { messageId } });
      if (upload) {
        // A sent file is never needed again: keep its size, not megabytes of base64, for the retention period.
        const { [upload.field]: _file, ...sentParams } = params;
        const { data, ...sentUpload } = upload;
        this.ctx.store.setJobPayload(job.id, { method, params: sentParams, upload: { ...sentUpload, data: "", bytes: Buffer.from(data, "base64").length }, ...(fallback ? { fallback } : {}) });
      }
      this.ctx.metrics.sendsSucceeded++;
    } catch (error) {
      if (error instanceof RateLimitedError || (error instanceof TelegramError && error.errorCode === 429)) {
        // Flood waits are expected under load: wait and try again without spending an attempt.
        const seconds = error instanceof RateLimitedError ? error.retryAfterSeconds : (error.retryAfter ?? 1);
        this.ctx.store.rescheduleJob(job.id, now() + seconds * 1000, error.message, now(), false);
        return;
      }
      this.ctx.metrics.sendsFailed++;
      if (error instanceof TelegramError && error.errorCode >= 400 && error.errorCode < 500) {
        // Bad request, bot blocked, chat not found: retrying cannot help.
        this.ctx.store.finishJob(job.id, "failed", now(), { error: error.description });
        // A refused alert raises no alert, which would go to the same chat and fail again: /healthz
        // reports it, and as an error it also goes to Sentry.
        const logFailure = job.app === HUB_APP ? this.ctx.log.error : this.ctx.log.warn;
        logFailure("send failed", { job: job.id, app: job.app, bot: job.bot, error: error.description });
        if (job.app !== HUB_APP) raiseAlert(this.ctx, `failed:send:${job.app}`, `send job ${job.id} for app "${job.app}" failed: ${error.description}`);
        return;
      }
      this.retryOrDie(job, (error as Error).message);
    }
  }
}
