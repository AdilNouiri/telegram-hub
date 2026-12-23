import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const TOKEN = "TELEGRAM_HUB_GITHUB_PACKAGES_PUBLISH_TOKEN";
const OTHERS = { OTHER_PACKAGE_SETTING: "other-value", lower_case_setting: "lower-value" };

function checkout() {
  const root = mkdtempSync(join(tmpdir(), "publish-sdk-"));
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  const bin = join(root, "bin");
  const log = join(root, "npm.log");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });

  for (const dir of [join(repo, "scripts"), join(repo, "packages/sdk/dist"), bin]) mkdirSync(dir, { recursive: true });
  copyFileSync(join(import.meta.dirname, "../publish-sdk.sh"), join(repo, "scripts/publish-sdk.sh"));
  writeFileSync(join(repo, "packages/sdk/package.json"), '{"version":"9.9.9"}');
  writeFileSync(join(repo, ".gitignore"), "dist/\n*.tsbuildinfo\n");
  writeFileSync(join(repo, "packages/sdk/dist/stale.js"), "");
  writeFileSync(join(repo, "packages/sdk/tsconfig.build.tsbuildinfo"), "");
  writeFileSync(join(bin, "npm"), `#!/bin/sh\n{ echo "## $1"; env; } >>'${log}'\n`, { mode: 0o755 });

  execFileSync("git", ["init", "--quiet", "--bare", origin]);
  git("init", "--quiet");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--quiet", "--message", "test");
  git("remote", "add", "origin", origin);
  git("tag", "sdk-v9.9.9");
  git("push", "--quiet", "origin", "sdk-v9.9.9");

  const publish = (env: Record<string, string>) =>
    spawnSync("bash", ["scripts/publish-sdk.sh"], {
      cwd: repo,
      encoding: "utf8",
      env: { HOME: root, PATH: `${bin}:${process.env.PATH}`, ...env },
    });
  return { repo, log, publish };
}

describe("publish-sdk.sh", () => {
  it("gives no vault secret to npm ci and the check, and only the publish token to npm publish", () => {
    const { repo, log, publish } = checkout();
    const result = publish({ ...OTHERS, [TOKEN]: "publish-value" });
    assert.equal(result.status, 0, result.stderr);

    const [, install, check, release] = readFileSync(log, "utf8").split("## ");
    assert.match(install!, /^ci\n/);
    assert.match(check!, /^run\n/);
    assert.match(release!, /^publish\n/);
    for (const env of [install!, check!, release!]) assert.doesNotMatch(env, /other-value|lower-value/);
    for (const env of [install!, check!]) assert.doesNotMatch(env, /publish-value/);
    assert.match(release!, new RegExp(`^${TOKEN}=publish-value$`, "m"));

    assert.equal(existsSync(join(repo, "packages/sdk/dist")), false);
    assert.equal(existsSync(join(repo, "packages/sdk/tsconfig.build.tsbuildinfo")), false);
  });

  it("refuses to run without the publish token", () => {
    const { log, publish } = checkout();
    const result = publish(OTHERS);
    assert.equal(result.status, 2);
    assert.match(result.stderr, new RegExp(`${TOKEN} is not set`));
    assert.equal(existsSync(log), false);
  });
});
