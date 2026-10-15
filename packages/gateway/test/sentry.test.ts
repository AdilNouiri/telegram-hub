import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import * as Sentry from "@sentry/node";
import { createLogger } from "../src/log.ts";
import { startErrorReporting } from "../src/sentry.ts";
import { BOT_TOKEN, baseConfig, ENV, SIGNING_SECRET, startFakeTelegram } from "./helpers.ts";

/** A local stand-in for Sentry's ingest endpoint: records every envelope it receives. */
async function fakeSentry(): Promise<{ dsn: string; envelopes: string[]; server: Server }> {
  const envelopes: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    envelopes.push((req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { dsn: `http://public@127.0.0.1:${(server.address() as AddressInfo).port}/1`, envelopes, server };
}

describe("error reporting", () => {
  it("starts nothing without SENTRY_DSN", async () => {
    assert.equal(await startErrorReporting({}, (text) => text), undefined);
    assert.equal(Sentry.isInitialized(), false);
  });

  it("does not even load the SDK without SENTRY_DSN", () => {
    // This test file imports the SDK itself, so a separate process records what gets loaded.
    const module = new URL("../src/sentry.ts", import.meta.url).href;
    const script = `import { registerHooks } from "node:module";
      const resolved = [];
      registerHooks({ resolve: (specifier, context, next) => { const result = next(specifier, context); resolved.push(result.url); return result; } });
      const { startErrorReporting } = await import(${JSON.stringify(module)});
      await startErrorReporting({}, (text) => text);
      console.log(JSON.stringify({ module: resolved.includes(${JSON.stringify(module)}), sdk: resolved.filter((url) => url.includes("/@sentry/")) }));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { module: true, sdk: [] });
  });

  it("sends a logged error with its stack trace, without the bot token, the chat id or the message text", async () => {
    const sentry = await fakeSentry();
    try {
      const log = createLogger("error", () => {}, (message, fields) => reporter.capture(message, fields));
      log.addSecret(SIGNING_SECRET);
      const reporter = (await startErrorReporting({ SENTRY_DSN: sentry.dsn }, log.scrub))!;
      // Built at run time: Sentry also sends the source lines around each stack frame, where a
      // literal written here would show up.
      const chatId = -(1_001_234_567_890 + Number("0"));
      const userText = ["what", "the", "user", "wrote"].join(" ");
      log.error("send failed", {
        app: "ops",
        chatId,
        text: userText,
        error: new Error(`POST https://api.telegram.org/bot${BOT_TOKEN}/sendMessage failed for ${chatId}, signed ${SIGNING_SECRET}`),
      });
      assert.equal(await reporter.flush(5000), true);
      const sent = sentry.envelopes.join("\n");
      assert.ok(sent.includes("POST https://api.telegram.org/bot[REDACTED]/sendMessage failed for [CHAT]"), sent);
      assert.ok(sent.includes("sentry.test.ts"), "the stack trace is sent");
      for (const secret of [BOT_TOKEN.split(":")[1]!, String(-chatId), userText, SIGNING_SECRET]) assert.ok(!sent.includes(secret), secret);
    } finally {
      sentry.server.close();
    }
  });

  it("lets an unhandled rejection stop the process, as Node does, after sending it", async () => {
    const sentry = await fakeSentry();
    try {
      const module = new URL("../src/sentry.ts", import.meta.url).href;
      const script = `import { startErrorReporting } from ${JSON.stringify(module)};
        await startErrorReporting({ SENTRY_DSN: ${JSON.stringify(sentry.dsn)} }, (text) => text);
        Promise.reject(new Error("rejected and never handled"));
        setTimeout(() => {}, 10_000);`;
      const child = spawn(process.execPath, ["--input-type=module", "--eval", script], { stdio: "ignore" });
      const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
      assert.notEqual(code, 0);
      assert.ok(sentry.envelopes.join("\n").includes("rejected and never handled"));
    } finally {
      sentry.server.close();
    }
  });

  it("keeps the hub running without Sentry, after one error line without the DSN, when the SDK cannot be loaded", async () => {
    const telegram = await startFakeTelegram();
    const dsnKey = "dsnpublickeyfortests";
    // The resolve hook stands in for an image whose node_modules has no @sentry/node.
    const main = new URL("../src/main.ts", import.meta.url).href;
    const script = `import { registerHooks } from "node:module";
      registerHooks({ resolve: (specifier, context, next) => next(specifier === "@sentry/node" ? "@sentry/node-not-installed" : specifier, context) });
      await import(${JSON.stringify(main)});`;
    const child = spawn(process.execPath, ["--conditions=source", "--input-type=module", "--eval", script], {
      env: {
        ...ENV,
        HUB_CONFIG_JSON: JSON.stringify(baseConfig("http://127.0.0.1:9")),
        HUB_TELEGRAM_API_URL: telegram.url,
        HUB_DB_PATH: ":memory:",
        HUB_HOST: "127.0.0.1",
        HUB_PORT: "0",
        SENTRY_DSN: `http://${dsnKey}@127.0.0.1:9/1`,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
    try {
      const ready = await Promise.race([
        new Promise<boolean>((resolve) => child.stdout.on("data", () => stdout.includes('"msg":"bot ready"') && resolve(true))),
        exited.then(() => false),
      ]);
      assert.ok(ready, `the hub stopped at startup:\n${stdout}${stderr}`);
      const errorLines = stdout.split("\n").filter((line) => line.includes('"level":"error"'));
      assert.equal(errorLines.length, 1, stdout);
      assert.match(errorLines[0]!, /Sentry/);
      assert.ok(!stdout.includes(dsnKey) && !stderr.includes(dsnKey), `${stdout}${stderr}`);
      child.kill("SIGTERM");
      assert.equal(await exited, 0);
    } finally {
      child.kill();
      await telegram.close();
    }
  });
});
