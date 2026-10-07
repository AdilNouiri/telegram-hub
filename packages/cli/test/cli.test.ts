import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { run, sha256Hex, UsageError } from "../src/commands.ts";

function io(env: Record<string, string> = {}, stdin = "") {
  const lines: string[] = [];
  return { lines, io: { env, out: (line: string) => lines.push(line), readStdin: async () => stdin } };
}

describe("tg-hub", () => {
  it("new-key prints a key and the hash the config expects; hash-key agrees", async () => {
    const generated = io();
    assert.equal(await run(["new-key"], generated.io), 0);
    const [, key, , hash] = generated.lines[0]!.split("\n").map((line) => line.trim());
    assert.match(key!, /^thk_[A-Za-z0-9_-]{43}$/);
    assert.equal(hash, sha256Hex(key!));
    const hashed = io({}, `${key}\n`);
    await run(["hash-key"], hashed.io);
    assert.equal(hashed.lines[0], hash);
  });

  it("check-config exits 0 on a valid file and 1 with the problems on an invalid one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-hub-"));
    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify({ bots: { notify: { tokenEnv: "NOTIFY_TOKEN" } }, apps: { billing: { keySha256: sha256Hex("k"), bots: ["notify"] } } }));
    const ok = io({ NOTIFY_TOKEN: "1:x" });
    assert.equal(await run(["check-config", good], ok.io), 0);
    assert.match(ok.lines.join("\n"), /app billing: bots \[notify\], send-only/);

    const missingEnv = io();
    assert.equal(await run(["check-config", good], missingEnv.io), 1);
    assert.match(missingEnv.lines.join("\n"), /missing variable\(s\): NOTIFY_TOKEN/);
    assert.equal(await run(["check-config", good, "--skip-env"], io().io), 0);

    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ bots: {}, apps: {} }));
    const failed = io();
    assert.equal(await run(["check-config", bad, "--skip-env"], failed.io), 1);
    assert.match(failed.lines.join("\n"), /bots: must be an object with at least one bot/);
  });

  it("admin commands need HUB_URL and HUB_ADMIN_KEY", async () => {
    await assert.rejects(run(["metrics"], io().io), UsageError);
    await assert.rejects(run(["frobnicate"], io().io), /unknown command/);
  });
});
