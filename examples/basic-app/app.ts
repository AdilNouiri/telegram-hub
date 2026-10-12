// Minimal app behind a Telegram Hub: answers /ping, runs a /deploy approval and a
// multi-step review message. Run with: npm start --workspace examples/basic-app
import { createServer } from "node:http";
import { createTelegramHub, escapeHtml, memoryIdempotencyStore, nodeHandler, runOnce, type HubEvent } from "@adilnouiri/telegram-hub-sdk";

const hub = createTelegramHub({
  url: process.env.HUB_URL ?? "http://localhost:8080",
  appKey: process.env.HUB_APP_KEY ?? "",
  signingSecret: process.env.HUB_SIGNING_SECRET ?? "",
  bot: process.env.HUB_BOT ?? "ops",
});

// Delivery is at-least-once: guard side effects that must happen once with the event id.
// A real app keeps this in its database, in the same transaction as the side effect.
const handled = memoryIdempotencyStore();

async function onEvent(event: HubEvent): Promise<void> {
  const chatId = event.chat?.id;
  if (chatId === undefined) return;

  if (event.type === "command" && event.command === "ping") {
    await hub.send({ chatId, text: "pong", replyToMessageId: event.message.message_id });
  }

  if (event.type === "command" && event.command === "deploy") {
    const target = event.args || "production";
    await hub.ask({
      chatId,
      text: `Deploy <b>${escapeHtml(target)}</b>?`,
      parseMode: "HTML",
      options: ["Yes", "No"],
      metadata: { target },
    });
  }

  if (event.type === "command" && event.command === "review") {
    await hub.prompt({
      chatId,
      text: "Batch 42: 120 items, 3% unavailable.",
      mode: "persistent",
      options: [
        [{ label: "Pick a contact", value: "pick" }, { label: "Remove CC", value: "reset" }],
        [{ label: "Publish", value: "post", terminal: true, role: "admin" }, { label: "Reject", value: "reject", terminal: true }],
      ],
      metadata: { job: 42 },
    });
  }

  if (event.type === "answer" && event.kind === "button") {
    const outcome = await runOnce(handled, event.id, async () => {
      if (event.option?.value === "pick") await hub.updatePrompt(event.promptId, { text: "Batch 42: 120 items, 3% unavailable.\nCC: @contact" });
      if (event.option?.value === "reset") await hub.updatePrompt(event.promptId, { text: "Batch 42: 120 items, 3% unavailable." });
      if (event.option?.value === "Yes") await hub.send({ chatId, text: "Deployment started." });
    });
    if (!outcome.ran) console.log(`duplicate event ${event.id} ignored`);
  }
}

const port = Number(process.env.PORT ?? 3000);
createServer(nodeHandler({ signingSecret: process.env.HUB_SIGNING_SECRET ?? "" }, onEvent)).listen(port, () => {
  console.log(`example app listening on http://localhost:${port}`);
});
