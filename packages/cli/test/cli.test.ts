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

  it("groups add-link sends the requested rights and prints the link; groups leave calls the hub", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return Response.json({ ok: true, result: { url: "https://t.me/notify_bot?startgroup=hg_x&admin=delete_messages+pin_messages", expiresAt: "2026-10-10T00:00:00.000Z" } });
    }) as typeof fetch;
    const session = io({ HUB_URL: "http://hub.test/", HUB_ADMIN_KEY: "admin-key" });
    const withFetch = { ...session.io, fetch: fakeFetch };

    assert.equal(await run(["groups", "add-link", "notify", "client", "--admin", "delete_messages+pin_messages"], withFetch), 0);
    assert.equal(requests[0]!.url, "http://hub.test/admin/bots/notify/groups/client/link");
    assert.equal(requests[0]!.init.method, "POST");
    assert.deepEqual(JSON.parse(requests[0]!.init.body as string), { admin: ["delete_messages", "pin_messages"] });
    assert.match(session.lines.join("\n"), /https:\/\/t\.me\/notify_bot\?startgroup=hg_x&admin=delete_messages\+pin_messages/);

    assert.equal(await run(["groups", "leave", "notify", "client"], withFetch), 0);
    assert.equal(requests[1]!.url, "http://hub.test/admin/bots/notify/groups/client/leave");
    assert.equal(requests[1]!.init.method, "POST");

    await assert.rejects(run(["groups", "add-link", "notify"], withFetch), UsageError);
    await assert.rejects(run(["groups", "rename", "notify", "client"], withFetch), UsageError);
  });

  it("admin commands need HUB_URL and HUB_ADMIN_KEY", async () => {
    await assert.rejects(run(["metrics"], io().io), UsageError);
    await assert.rejects(run(["frobnicate"], io().io), /unknown command/);
  });
});
