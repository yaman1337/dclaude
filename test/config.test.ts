import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { isAllowed, loadClientConfig, loadConfig } from "../src/shared/config.ts";

const SECRET = "super-secret-token-value";

const baseEnv = {
  DISCORD_BOT_TOKEN: SECRET,
  FORUM_CHANNEL_ID: "123456789",
  ALLOWED_USER_IDS: "111, 222 ,333",
};

describe("loadConfig", () => {
  test("loads all fields with defaults", () => {
    const config = loadConfig(baseEnv);
    const stateDir = join(homedir(), ".claude-discord-bridge");
    expect(config.token).toBe(SECRET);
    expect(config.forumChannelId).toBe("123456789");
    expect(config.allowedUserIds).toEqual(new Set(["111", "222", "333"]));
    expect(config.stateDir).toBe(stateDir);
    expect(config.socketPath).toBe(join(stateDir, "bridge.sock"));
  });

  test("expands a leading ~ in BRIDGE_STATE_DIR", () => {
    const config = loadConfig({ ...baseEnv, BRIDGE_STATE_DIR: "~/custom" });
    expect(config.stateDir).toBe(join(homedir(), "custom"));
    expect(config.socketPath).toBe(join(homedir(), "custom", "bridge.sock"));
  });

  test("uses an absolute BRIDGE_STATE_DIR as-is", () => {
    const config = loadConfig({ ...baseEnv, BRIDGE_STATE_DIR: "/var/bridge" });
    expect(config.stateDir).toBe("/var/bridge");
    expect(config.socketPath).toBe("/var/bridge/bridge.sock");
  });

  test("missing token throws naming the variable", () => {
    const { DISCORD_BOT_TOKEN: _, ...env } = baseEnv;
    expect(() => loadConfig(env)).toThrow(/DISCORD_BOT_TOKEN/);
  });

  test("missing forum id throws naming the variable without echoing the token", () => {
    const { FORUM_CHANNEL_ID: _, ...env } = baseEnv;
    let message = "";
    try {
      loadConfig(env);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("FORUM_CHANNEL_ID");
    expect(message).not.toContain(SECRET);
  });

  test("empty allowlist throws", () => {
    expect(() => loadConfig({ ...baseEnv, ALLOWED_USER_IDS: "" })).toThrow(/ALLOWED_USER_IDS/);
    expect(() => loadConfig({ ...baseEnv, ALLOWED_USER_IDS: " , ,  " })).toThrow(/ALLOWED_USER_IDS/);
    const { ALLOWED_USER_IDS: _, ...env } = baseEnv;
    expect(() => loadConfig(env)).toThrow(/ALLOWED_USER_IDS/);
  });
});

describe("isAllowed", () => {
  test("is true only for listed ids", () => {
    const config = loadConfig(baseEnv);
    expect(isAllowed(config, "111")).toBe(true);
    expect(isAllowed(config, "333")).toBe(true);
    expect(isAllowed(config, "444")).toBe(false);
    expect(isAllowed(config, "")).toBe(false);
    expect(isAllowed(config, " 111")).toBe(false);
  });
});

describe("loadClientConfig", () => {
  test("does not require the token, forum id or allowlist", () => {
    const config = loadClientConfig({});
    const stateDir = join(homedir(), ".claude-discord-bridge");
    expect(config).toEqual({ stateDir, socketPath: join(stateDir, "bridge.sock") });
    expect("token" in config).toBe(false);
  });

  test("honours BRIDGE_STATE_DIR", () => {
    const config = loadClientConfig({ BRIDGE_STATE_DIR: "~/x" });
    expect(config.stateDir).toBe(join(homedir(), "x"));
    expect(config.socketPath).toBe(join(homedir(), "x", "bridge.sock"));
  });
});
