import type { TgUpdate } from "@adilnouiri/telegram-hub-sdk";
import { raiseAlert, type HubContext } from "./context.ts";
import { buildEvent } from "./events.ts";
import { botThread, groupChatId, linkGroup, trackMembership } from "./groups.ts";
import { answerCallback, handlePromptPress, handlePromptReply, UI_TEXT, type Effect } from "./prompts.ts";
import { route, type RouteLookups } from "./router.ts";

function lookups(ctx: HubContext, botName: string): RouteLookups {
  return {
    textPromptFor(chatId, messageId) {
      const row = ctx.store.promptForMessage(botName, chatId, messageId);
      return row && row.kind === "text" && row.status === "open" ? row.id : undefined;
    },
    senderOf(chatId, messageId) {
      const app = ctx.store.senderOf(botName, chatId, messageId);
      const config = app ? ctx.config.apps.get(app) : undefined;
      return config?.deliveryUrl && config.bots.includes(botName) ? app : undefined;
    },
    groupChat(group) {
      return groupChatId(ctx, group);
    },
    botThread(chatId) {
      return botThread(ctx, botName, chatId);
    },
  };
}

/** Routes an update and queues its events. Runs in the ingest transaction; returns the Telegram calls to make afterwards. */
function routeUpdate(ctx: HubContext, botName: string, update: TgUpdate, now: number): Effect[] {
  const bot = ctx.bots.get(botName)!;
  const callback = update.callback_query;
  const decision = route(bot.config, update, lookups(ctx, botName), bot.username);
  switch (decision.action) {
    case "drop": {
      const fields = { bot: botName, update: update.update_id, chat: decision.classified?.chat?.id, user: decision.classified?.from?.id, reason: decision.reason };
      if (decision.reason === "unauthorized") ctx.metrics.updatesUnauthorized++;
      else ctx.metrics.updatesUnrouted++;
      ctx.log.debug("update dropped", fields);
      // Answer the callback anyway, otherwise the user's button keeps spinning.
      return callback ? [answerCallback(ctx, botName, callback.id, decision.reason === "unauthorized" ? UI_TEXT.notAllowed : undefined)] : [];
    }
    case "prompt-press":
      return handlePromptPress(ctx, botName, update, decision.classified, decision);
    case "prompt-reply":
      handlePromptReply(ctx, botName, update, decision.classified, decision.promptId);
      return [];
    case "deliver": {
      for (const app of decision.apps) {
        const replyToMessageId = decision.replyTo?.app === app ? decision.replyTo.messageId : undefined;
        const event = buildEvent(botName, update, decision.classified, now, replyToMessageId);
        ctx.store.enqueue({ kind: "deliver", app, bot: botName, orderKey: `${app}:${botName}:${event.chat?.id ?? "-"}`, payload: event, now });
        ctx.metrics.eventsQueued++;
      }
      return [];
    }
  }
}

/**
 * Takes one update from Telegram (webhook or polling): drops duplicates, routes it and queues
 * the resulting events, all in one transaction. Returns the Telegram calls to make afterwards.
 */
export function ingest(ctx: HubContext, botName: string, update: TgUpdate): Effect[] {
  const bot = ctx.bots.get(botName)!;
  const now = ctx.now();
  ctx.metrics.updatesReceived++;
  bot.lastUpdateAt = now;
  const callback = update.callback_query;
  let effects: Effect[];
  try {
    effects = ctx.store.transaction((): Effect[] => {
      if (!ctx.store.markSeen(botName, `u:${update.update_id}`, now)) {
        ctx.metrics.updatesDuplicate++;
        return [];
      }
      // A callback query id is unique per button press; seeing it twice means a redelivery.
      if (callback && !ctx.store.markSeen(botName, `cb:${callback.id}`, now)) {
        ctx.metrics.updatesDuplicate++;
        return [];
      }
      const topics = trackMembership(ctx, botName, update, now);
      const linked = linkGroup(ctx, botName, update, bot.username, now);
      if (linked) return linked;
      return [...topics, ...routeUpdate(ctx, botName, update, now)];
    });
  } catch (error) {
    // The rollback also removed the seen markers. Put them back so Telegram's redelivery is dropped
    // as a duplicate: the same input fails the same way, and an unacknowledged update holds back every
    // later one for this bot. A storage failure throws again here and stays unacknowledged, so it is retried.
    ctx.store.transaction(() => {
      ctx.store.markSeen(botName, `u:${update.update_id}`, now);
      if (callback) ctx.store.markSeen(botName, `cb:${callback.id}`, now);
    });
    bot.lastError = { at: now, message: `update ${update.update_id}: ${(error as Error).message}` };
    ctx.log.error("update dropped after a processing error", { bot: botName, update: update.update_id, error });
    raiseAlert(ctx, `ingest:${botName}`, `bot ${botName}: update ${update.update_id} was dropped after a processing error: ${(error as Error).message}`);
    effects = callback ? [answerCallback(ctx, botName, callback.id, UI_TEXT.unavailable)] : [];
  }
  ctx.kickQueue();
  return effects;
}

export async function runEffects(effects: Effect[]): Promise<void> {
  for (const effect of effects) await effect();
}
