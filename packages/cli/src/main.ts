#!/usr/bin/env node
import { run, UsageError } from "./commands.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

try {
  process.exitCode = await run(process.argv.slice(2), { env: process.env, out: (line) => console.log(line), readStdin });
} catch (error) {
  console.error(error instanceof UsageError ? error.message : `error: ${(error as Error).message}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
