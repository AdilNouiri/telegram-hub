import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { PromptOption } from "@adilnouiri/telegram-hub-sdk";

export type JobKind = "deliver" | "send";
/** pending: waiting or retrying; done: succeeded; failed: permanent Telegram refusal; dead: out of retries. */
export type JobStatus = "pending" | "done" | "failed" | "dead";

export interface JobRow {
  id: number;
  kind: JobKind;
  app: string;
  bot: string;
  order_key: string | null;
  group_id: string | null;
  payload: string;
  status: JobStatus;
  attempts: number;
  next_at: number;
  last_error: string | null;
  result: string | null;
  created_at: number;
  updated_at: number;
}

export interface PromptRow {
  id: string;
  app: string;
  bot: string;
  chat_id: number;
  thread_id: number | null;
  message_id: number;
  kind: "buttons" | "text";
  mode: "once" | "persistent";
  version: number;
  options: string;
  role: string | null;
  metadata: string | null;
  status: "open" | "closed" | "expired";
  created_at: number;
  expires_at: number;
}

export interface StoredOption extends PromptOption {
  value: string;
}

/** The last membership state of a bot in a group, supergroup or channel. */
export interface BotChatRow {
  bot: string;
  chat_id: number;
  type: string;
  title: string | null;
  /** ChatMember status: creator, administrator, member, restricted, left or kicked. */
  status: string;
  /** JSON list of the administrator rights the bot holds, when it is an administrator. */
  rights: string | null;
  /** Telegram's date of the change, in milliseconds. */
  changed_at: number;
}

/** The forum topic the hub creates for a bot of a declared group, in the group's chat. */
export interface GroupTopicRow {
  group_key: string;
  bot: string;
  chat_id: number;
  /** creating: the createForumTopic call is running; created: `thread_id` is the topic; failed: the last attempt failed; interrupted: the hub stopped during the call. */
  status: "creating" | "created" | "failed" | "interrupted";
  thread_id: number | null;
  error: string | null;
  changed_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS seen (
  bot TEXT NOT NULL,
  key TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (bot, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  app TEXT NOT NULL,
  bot TEXT NOT NULL,
  order_key TEXT,
  group_id TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (status, next_at);
CREATE INDEX IF NOT EXISTS jobs_order ON jobs (order_key, status, id);
CREATE INDEX IF NOT EXISTS jobs_group ON jobs (group_id);
CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  bot TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  thread_id INTEGER,
  message_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  mode TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  options TEXT NOT NULL,
  role TEXT,
  metadata TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS prompts_message ON prompts (bot, chat_id, message_id);
CREATE INDEX IF NOT EXISTS prompts_expiry ON prompts (status, expires_at);
CREATE TABLE IF NOT EXISTS sent (
  bot TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  app TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (bot, chat_id, message_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_chats (
  bot TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  title TEXT,
  status TEXT NOT NULL,
  rights TEXT,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (bot, chat_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS group_link_tokens (
  token TEXT PRIMARY KEY,
  group_key TEXT NOT NULL,
  bot TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_chats (
  group_key TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  linked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_bots (
  group_key TEXT NOT NULL,
  bot TEXT NOT NULL,
  linked_at INTEGER NOT NULL,
  PRIMARY KEY (group_key, bot)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS group_topics (
  group_key TEXT NOT NULL,
  bot TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  thread_id INTEGER,
  error TEXT,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (group_key, bot, chat_id)
) WITHOUT ROWID;
`;

/**
 * All durable state lives in one SQLite file. A single gateway process owns it:
 * the queue workers, the update de-duplication and the polling offsets assume no second writer.
 */
export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private readonly statements = new Map<string, StatementSync>();

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, (statement = this.db.prepare(sql)));
    return statement;
  }

  private run(sql: string, ...params: SQLInputValue[]) {
    return this.statement(sql).run(...params);
  }

  private get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.statement(sql).get(...params) as T | undefined;
  }

  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.statement(sql).all(...params) as T[];
  }

  /** Records a key; returns false when it was already recorded (a duplicate). */
  markSeen(bot: string, key: string, now: number): boolean {
    return this.run("INSERT OR IGNORE INTO seen (bot, key, at) VALUES (?, ?, ?)", bot, key, now).changes > 0;
  }

  /** When the bot's last new update arrived: ingest records every seen key at arrival. */
  lastUpdateAt(bot: string): number | undefined {
    return this.get<{ at: number | null }>("SELECT MAX(at) AS at FROM seen WHERE bot = ?", bot)?.at ?? undefined;
  }

  // -- jobs -----------------------------------------------------------------

  enqueue(job: { kind: JobKind; app: string; bot: string; orderKey?: string; groupId?: string; payload: unknown; now: number }): number {
    const result = this.run(
      "INSERT INTO jobs (kind, app, bot, order_key, group_id, payload, next_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      job.kind,
      job.app,
      job.bot,
      job.orderKey ?? null,
      job.groupId ?? null,
      JSON.stringify(job.payload),
      job.now,
      job.now,
      job.now,
    );
    return Number(result.lastInsertRowid);
  }

  /**
   * Pending jobs that are due, oldest first. A job is skipped while an older pending job
   * shares its order key, which keeps per-chat order even when a job is waiting to retry.
   */
  dueJobs(now: number, limit: number): JobRow[] {
    return this.all<JobRow>(
      `SELECT * FROM jobs AS j
       WHERE j.status = 'pending' AND j.next_at <= ?
         AND (j.order_key IS NULL OR NOT EXISTS (
           SELECT 1 FROM jobs AS older
           WHERE older.order_key = j.order_key AND older.status = 'pending' AND older.id < j.id))
       ORDER BY j.id LIMIT ?`,
      now,
      limit,
    );
  }

  nextDueAt(): number | undefined {
    return this.get<{ at: number | null }>("SELECT MIN(next_at) AS at FROM jobs WHERE status = 'pending'")?.at ?? undefined;
  }

  getJob(id: number): JobRow | undefined {
    return this.get<JobRow>("SELECT * FROM jobs WHERE id = ?", id);
  }

  finishJob(id: number, status: Exclude<JobStatus, "pending">, now: number, details: { error?: string; result?: unknown } = {}): void {
    this.run(
      "UPDATE jobs SET status = ?, last_error = ?, result = ?, updated_at = ?, attempts = attempts + 1 WHERE id = ?",
      status,
      details.error ?? null,
      details.result === undefined ? null : JSON.stringify(details.result),
      now,
      id,
    );
  }

  /** Replaces a job's payload, such as to drop an uploaded file once it is sent. */
  setJobPayload(id: number, payload: unknown): void {
    this.run("UPDATE jobs SET payload = ? WHERE id = ?", JSON.stringify(payload), id);
  }

  /** Schedules a retry. `countAttempt` is false for Telegram flood waits, which are not failures. */
  rescheduleJob(id: number, nextAt: number, error: string, now: number, countAttempt: boolean): void {
    this.run(
      `UPDATE jobs SET next_at = ?, last_error = ?, updated_at = ?, attempts = attempts + ? WHERE id = ?`,
      nextAt,
      error,
      now,
      countAttempt ? 1 : 0,
      id,
    );
  }

  jobCounts(): { kind: JobKind; status: JobStatus; count: number }[] {
    return this.all("SELECT kind, status, COUNT(*) AS count FROM jobs GROUP BY kind, status ORDER BY kind, status");
  }

  /** How many jobs of `app` became `failed` or `dead` after `since` and after the app's last job that succeeded. */
  failuresSinceLastSuccess(app: string, since: number): number {
    return (
      this.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM jobs
         WHERE status IN ('failed', 'dead') AND app = ? AND updated_at > ?
           AND updated_at > COALESCE((SELECT MAX(updated_at) FROM jobs WHERE status = 'done' AND app = ?), 0)`,
        app,
        since,
        app,
      )?.count ?? 0
    );
  }

  listJobs(filter: { status: JobStatus; app?: string; limit: number }): JobRow[] {
    if (filter.app) return this.all<JobRow>("SELECT * FROM jobs WHERE status = ? AND app = ? ORDER BY id DESC LIMIT ?", filter.status, filter.app, filter.limit);
    return this.all<JobRow>("SELECT * FROM jobs WHERE status = ? ORDER BY id DESC LIMIT ?", filter.status, filter.limit);
  }

  /** Puts dead jobs back in the queue with a fresh attempt budget. Returns how many were replayed. */
  replayDead(now: number, filter: { id?: number; app?: string }): number {
    if (filter.id !== undefined) {
      return Number(this.run("UPDATE jobs SET status = 'pending', attempts = 0, next_at = ?, updated_at = ? WHERE id = ? AND status = 'dead'", now, now, filter.id).changes);
    }
    if (filter.app) {
      return Number(this.run("UPDATE jobs SET status = 'pending', attempts = 0, next_at = ?, updated_at = ? WHERE app = ? AND status = 'dead'", now, now, filter.app).changes);
    }
    return Number(this.run("UPDATE jobs SET status = 'pending', attempts = 0, next_at = ?, updated_at = ? WHERE status = 'dead'", now, now).changes);
  }

  /** When an event of `bot` was last delivered to `app` and acknowledged. */
  lastDeliveryAt(app: string, bot: string): number | undefined {
    return this.get<{ at: number | null }>("SELECT MAX(updated_at) AS at FROM jobs WHERE kind = 'deliver' AND status = 'done' AND app = ? AND bot = ?", app, bot)?.at ?? undefined;
  }

  jobsInGroup(groupId: string, app: string): JobRow[] {
    return this.all<JobRow>("SELECT * FROM jobs WHERE group_id = ? AND app = ? ORDER BY id", groupId, app);
  }

  // -- prompts --------------------------------------------------------------

  insertPrompt(prompt: Omit<PromptRow, "status" | "version">): void {
    this.run(
      `INSERT INTO prompts (id, app, bot, chat_id, thread_id, message_id, kind, mode, options, role, metadata, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      prompt.id,
      prompt.app,
      prompt.bot,
      prompt.chat_id,
      prompt.thread_id,
      prompt.message_id,
      prompt.kind,
      prompt.mode,
      prompt.options,
      prompt.role,
      prompt.metadata,
      prompt.created_at,
      prompt.expires_at,
    );
  }

  getPrompt(id: string): PromptRow | undefined {
    return this.get<PromptRow>("SELECT * FROM prompts WHERE id = ?", id);
  }

  promptForMessage(bot: string, chatId: number, messageId: number): PromptRow | undefined {
    return this.get<PromptRow>("SELECT * FROM prompts WHERE bot = ? AND chat_id = ? AND message_id = ? ORDER BY created_at DESC LIMIT 1", bot, chatId, messageId);
  }

  /** Atomically moves an open prompt to `status`; false when it was no longer open (a concurrent or repeated answer). */
  closePrompt(id: string, status: "closed" | "expired"): boolean {
    return this.run("UPDATE prompts SET status = ? WHERE id = ? AND status = 'open'", status, id).changes > 0;
  }

  setPromptOptions(id: string, options: string): number {
    this.run("UPDATE prompts SET options = ?, version = version + 1 WHERE id = ?", options, id);
    return this.getPrompt(id)?.version ?? 0;
  }

  expiredPrompts(now: number, limit: number): PromptRow[] {
    return this.all<PromptRow>("SELECT * FROM prompts WHERE status = 'open' AND expires_at <= ? LIMIT ?", now, limit);
  }

  // -- messages sent by apps ------------------------------------------------

  recordSent(bot: string, chatId: number, messageId: number, app: string, now: number): void {
    this.run("INSERT OR REPLACE INTO sent (bot, chat_id, message_id, app, at) VALUES (?, ?, ?, ?, ?)", bot, chatId, messageId, app, now);
  }

  senderOf(bot: string, chatId: number, messageId: number): string | undefined {
    return this.get<{ app: string }>("SELECT app FROM sent WHERE bot = ? AND chat_id = ? AND message_id = ?", bot, chatId, messageId)?.app;
  }

  // -- chats the bots are in -------------------------------------------------

  /** Records a membership change, unless a later change of the same bot in the same chat is already recorded. */
  recordBotChat(row: BotChatRow): void {
    this.run(
      `INSERT INTO bot_chats (bot, chat_id, type, title, status, rights, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bot, chat_id) DO UPDATE SET
         type = excluded.type, title = COALESCE(excluded.title, bot_chats.title), status = excluded.status,
         rights = excluded.rights, changed_at = excluded.changed_at
       WHERE excluded.changed_at >= bot_chats.changed_at`,
      row.bot,
      row.chat_id,
      row.type,
      row.title,
      row.status,
      row.rights,
      row.changed_at,
    );
  }

  /**
   * Records that the bot is in the chat: a new chat becomes `member`, and so does an older `left` or
   * `kicked` status. A recorded present status (member, administrator...) is kept with its rights.
   */
  recordBotPresent(row: Pick<BotChatRow, "bot" | "chat_id" | "type" | "title" | "changed_at">): void {
    this.run(
      `INSERT INTO bot_chats (bot, chat_id, type, title, status, rights, changed_at) VALUES (?, ?, ?, ?, 'member', NULL, ?)
       ON CONFLICT (bot, chat_id) DO UPDATE SET
         type = excluded.type, title = COALESCE(excluded.title, bot_chats.title), status = 'member', rights = NULL, changed_at = excluded.changed_at
       WHERE bot_chats.status IN ('left', 'kicked') AND excluded.changed_at >= bot_chats.changed_at`,
      row.bot,
      row.chat_id,
      row.type,
      row.title,
      row.changed_at,
    );
  }

  /** Marks the bot as gone from the chat after a successful leaveChat, whatever the dates say. */
  markBotLeft(bot: string, chatId: number, now: number): void {
    this.run("UPDATE bot_chats SET status = 'left', rights = NULL, changed_at = MAX(changed_at, ?) WHERE bot = ? AND chat_id = ?", now, bot, chatId);
  }

  botChats(): BotChatRow[] {
    return this.all<BotChatRow>("SELECT * FROM bot_chats ORDER BY bot, chat_id");
  }

  botChat(bot: string, chatId: number): BotChatRow | undefined {
    return this.get<BotChatRow>("SELECT * FROM bot_chats WHERE bot = ? AND chat_id = ?", bot, chatId);
  }

  // -- group links ----------------------------------------------------------

  createGroupLinkToken(link: { token: string; group: string; bot: string; expiresAt: number }): void {
    this.run("INSERT INTO group_link_tokens (token, group_key, bot, expires_at) VALUES (?, ?, ?, ?)", link.token, link.group, link.bot, link.expiresAt);
  }

  /** Removes and returns the token if it was issued for `bot`, so a token links at most once. */
  takeGroupLinkToken(token: string, bot: string): { group_key: string; expires_at: number } | undefined {
    return this.get("DELETE FROM group_link_tokens WHERE token = ? AND bot = ? RETURNING group_key, expires_at", token, bot);
  }

  linkGroupChat(group: string, chatId: number, now: number): void {
    this.run(
      "INSERT INTO group_chats (group_key, chat_id, linked_at) VALUES (?, ?, ?) ON CONFLICT (group_key) DO UPDATE SET chat_id = excluded.chat_id, linked_at = excluded.linked_at",
      group,
      chatId,
      now,
    );
  }

  linkedGroupChat(group: string): number | undefined {
    return this.get<{ chat_id: number }>("SELECT chat_id FROM group_chats WHERE group_key = ?", group)?.chat_id;
  }

  /** Records that a link token issued for `bot` linked `group`, which makes the bot one of the group's bots. */
  linkGroupBot(group: string, bot: string, now: number): void {
    this.run("INSERT INTO group_bots (group_key, bot, linked_at) VALUES (?, ?, ?) ON CONFLICT (group_key, bot) DO UPDATE SET linked_at = excluded.linked_at", group, bot, now);
  }

  isGroupBotLinked(group: string, bot: string): boolean {
    return this.get("SELECT 1 FROM group_bots WHERE group_key = ? AND bot = ?", group, bot) !== undefined;
  }

  // -- forum topics the hub creates -----------------------------------------

  groupTopic(group: string, bot: string, chatId: number): GroupTopicRow | undefined {
    return this.get<GroupTopicRow>("SELECT * FROM group_topics WHERE group_key = ? AND bot = ? AND chat_id = ?", group, bot, chatId);
  }

  /**
   * Marks the bot's topic in the chat as being created, when nothing is recorded yet or the last attempt
   * failed; `retryInterrupted` also takes over an attempt the hub stopped during. Returns false when the
   * topic exists or another attempt owns it, so at most one createForumTopic call runs for it.
   */
  claimGroupTopic(group: string, bot: string, chatId: number, now: number, retryInterrupted: boolean): boolean {
    const result = this.run(
      `INSERT INTO group_topics (group_key, bot, chat_id, status, thread_id, error, changed_at) VALUES (?, ?, ?, 'creating', NULL, NULL, ?)
       ON CONFLICT (group_key, bot, chat_id) DO UPDATE SET status = 'creating', error = NULL, changed_at = excluded.changed_at
       WHERE group_topics.status = 'failed' OR (? AND group_topics.status = 'interrupted')`,
      group,
      bot,
      chatId,
      now,
      retryInterrupted ? 1 : 0,
    );
    return result.changes > 0;
  }

  /** Records the outcome of an attempt that `claimGroupTopic` started. */
  finishGroupTopic(group: string, bot: string, chatId: number, outcome: { thread: number } | { error: string }, now: number): void {
    this.run(
      "UPDATE group_topics SET status = ?, thread_id = ?, error = ?, changed_at = ? WHERE group_key = ? AND bot = ? AND chat_id = ? AND status = 'creating'",
      "thread" in outcome ? "created" : "failed",
      "thread" in outcome ? outcome.thread : null,
      "error" in outcome ? outcome.error : null,
      now,
      group,
      bot,
      chatId,
    );
  }

  /** Marks the attempts left running by a previous process as interrupted: their topic may or may not exist. Call it at startup. */
  interruptGroupTopics(now: number): void {
    this.run("UPDATE group_topics SET status = 'interrupted', changed_at = ? WHERE status = 'creating'", now);
  }

  // -- misc -----------------------------------------------------------------

  getValue(key: string): string | undefined {
    return this.get<{ value: string }>("SELECT value FROM kv WHERE key = ?", key)?.value;
  }

  setValue(key: string, value: string): void {
    this.run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }

  /** Deletes history older than `before`: seen keys, finished jobs, sent-message records, closed prompts and expired group links. */
  prune(before: number): void {
    this.transaction(() => {
      this.run("DELETE FROM seen WHERE at < ?", before);
      this.run("DELETE FROM jobs WHERE status IN ('done', 'failed') AND updated_at < ?", before);
      this.run("DELETE FROM sent WHERE at < ?", before);
      this.run("DELETE FROM prompts WHERE status != 'open' AND expires_at < ?", before);
      this.run("DELETE FROM group_link_tokens WHERE expires_at < ?", before);
    });
  }
}
