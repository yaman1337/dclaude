import { homedir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

export type ClientConfig = {
  stateDir: string;
  socketPath: string;
};

export type Config = ClientConfig & {
  token: string;
  forumChannelId: string;
  allowedUserIds: Set<string>;
};

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export function loadClientConfig(env: Env = process.env): ClientConfig {
  const rawStateDir = env.BRIDGE_STATE_DIR?.trim();
  const stateDir = rawStateDir ? expandHome(rawStateDir) : join(homedir(), ".claude-discord-bridge");
  return { stateDir, socketPath: join(stateDir, "bridge.sock") };
}

export function loadConfig(env: Env = process.env): Config {
  const token = required(env, "DISCORD_BOT_TOKEN");
  const forumChannelId = required(env, "FORUM_CHANNEL_ID");
  const allowedUserIds = new Set(
    (env.ALLOWED_USER_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
  if (allowedUserIds.size === 0) {
    throw new Error("ALLOWED_USER_IDS must list at least one Discord user id");
  }
  return { ...loadClientConfig(env), token, forumChannelId, allowedUserIds };
}

export function isAllowed(config: Pick<Config, "allowedUserIds">, userId: string): boolean {
  return config.allowedUserIds.has(userId);
}
