import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** `$XDG_CONFIG_HOME`, else the platform's per-user configuration directory. */
export function defaultSessionFile(env: Record<string, string | undefined>, platform: NodeJS.Platform, home: string): string {
  const configDir = env.XDG_CONFIG_HOME || (platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config"));
  return join(configDir, "telegram-hub", "group-admin.session");
}

export function readSession(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Writes the session readable by the user only, replacing any older file atomically. */
export function writeSession(file: string, session: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // A fresh file created with mode 0600 keeps that mode even when an older session file was wider.
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, session, { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}

export function deleteSession(file: string): void {
  rmSync(file, { force: true });
}
