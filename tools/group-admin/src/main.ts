#!/usr/bin/env node
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { run, UsageError } from "./commands.ts";
import { defaultSessionFile } from "./session.ts";

const out = (line: string) => console.log(line);

async function ask(question: string): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await reader.question(question);
  } finally {
    reader.close();
  }
}

/** Reads a line without echoing it, for the two-step verification password. */
async function askHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) return ask(question);
  process.stdout.write(question);
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (result: () => void) => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
      result();
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return finish(() => resolve(value));
        if (char === "\u0003") return finish(() => reject(new Error("cancelled")));
        value = char === "\u007f" || char === "\b" ? value.slice(0, -1) : value + char;
      }
    };
    process.stdin.on("data", onData);
  });
}

try {
  process.exitCode = await run(process.argv.slice(2), {
    env: process.env,
    out,
    ask,
    sessionFile: defaultSessionFile(process.env, process.platform, homedir()),
    telegram: async (credentials) => (await import("./teleproto.ts")).teleprotoTelegram(credentials, { ask, askHidden, out }),
  });
} catch (error) {
  console.error(error instanceof UsageError ? error.message : `error: ${(error as Error).message}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
