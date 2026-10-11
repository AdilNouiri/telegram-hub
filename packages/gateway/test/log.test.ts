import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLogger } from "../src/log.ts";
import { BOT_TOKEN } from "./helpers.ts";

describe("logger", () => {
  it("leaves no secret readable in an object nested deeper than it inspects", () => {
    const lines: string[] = [];
    const log = createLogger("info", (line) => lines.push(line));
    log.addSecret("registered-secret-value");
    const deep = { a: { b: { c: { d: { e: { token: "plain-token-value", note: `uses ${BOT_TOKEN}`, other: "registered-secret-value" } } } } } };
    log.info("deep", { deep });
    assert.equal(lines.length, 1);
    for (const secret of ["plain-token-value", BOT_TOKEN, "registered-secret-value"]) assert.ok(!lines[0]!.includes(secret), secret);
  });
});
