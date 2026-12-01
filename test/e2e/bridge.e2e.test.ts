import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult, Notification, Request, Result } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import { Bridge } from "../../src/daemon/bridge.ts";
import { permCustomId } from "../../src/daemon/port.ts";
import { startSocketServer } from "../../src/daemon/socket.ts";
import type { Config } from "../../src/shared/config.ts";
import { FakeDiscordPort, type FakeUser } from "./fakePort.ts";

const ROOT = join(import.meta.dir, "..", "..");
const HOOK = join(ROOT, "src", "hooks", "register.ts");
const FIXTURE = join(ROOT, "test", "fixtures", "transcript.jsonl");
const ALICE: FakeUser = { userId: "111", userName: "alice" };
const STRANGER: FakeUser = { userId: "999", userName: "mallory" };
const CLAUDE_PID = "4242";
const TEST_TIMEOUT = 20_000;

const ChannelNotificationSchema = z.object({
  method: z.literal("notifications/claude/channel"),
  params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()) }),
});

const PermissionNotificationSchema = z.object({
  method: z.literal("notifications/claude/channel/permission"),
  params: z.object({ request_id: z.string(), behavior: z.enum(["allow", "deny"]) }),
});

type ChannelNotification = z.infer<typeof ChannelNotificationSchema>;
type PermissionNotification = z.infer<typeof PermissionNotificationSchema>;

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await Bun.sleep(10);
  }
}

interface McpChannel {
  client: Client<Request, Notification, Result>;
  inbound: ChannelNotification[];
  verdicts: PermissionNotification[];
}

let dir: string;
let config: Config;
let cleanups: (() => void | Promise<void>)[];

beforeEach(() => {
  dir = mkdtempSync("/tmp/cdb-e2e-");
  const stateDir = join(dir, "state");
  config = {
    token: "x",
    forumChannelId: "forum",
    allowedUserIds: new Set([ALICE.userId]),
    stateDir,
    socketPath: join(stateDir, "bridge.sock"),
  };
  cleanups = [];
});

afterEach(async () => {
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  return { ...env, BRIDGE_STATE_DIR: config.stateDir, CLAUDE_BRIDGE_PID: CLAUDE_PID, BRIDGE_DEBUG: "" };
}

async function startBridge(port: FakeDiscordPort): Promise<void> {
  const bridge = new Bridge(config, port, {
    queue: { maxPerWindow: 1000, windowMs: 10, retryBaseMs: 1 },
    pollIntervalMs: 20,
    endGraceMs: 30,
    log: () => {},
  });
  const server = await startSocketServer(config.socketPath, bridge.socketHandlers);
  bridge.attachSocket(server);
  cleanups.push(async () => {
    await bridge.stop(500);
    server.stop();
  });
}

async function runHook(mode: "start" | "end", sessionId: string, transcriptPath: string): Promise<number> {
  const input = JSON.stringify({
    session_id: sessionId,
    transcript_path: transcriptPath,
    cwd: "/home/user/project",
    hook_event_name: mode === "start" ? "SessionStart" : "SessionEnd",
  });
  const proc = Bun.spawn([process.execPath, "run", HOOK, mode], {
    cwd: ROOT,
    stdin: new TextEncoder().encode(input),
    stdout: "ignore",
    stderr: "ignore",
    env: childEnv(),
  });
  cleanups.push(() => proc.kill());
  return proc.exited;
}

async function startChannel(): Promise<McpChannel> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["run", "src/channel/index.ts"],
    cwd: ROOT,
    env: { ...childEnv(), BRIDGE_CHANNEL_LOG: join(dir, "channel.log") },
    stderr: "ignore",
  });
  const client = new Client<Request, Notification, Result>({ name: "e2e", version: "0.0.0" });
  const inbound: ChannelNotification[] = [];
  const verdicts: PermissionNotification[] = [];
  client.setNotificationHandler(ChannelNotificationSchema, (n) => {
    inbound.push(n);
  });
  client.setNotificationHandler(PermissionNotificationSchema, (n) => {
    verdicts.push(n);
  });
  cleanups.push(() => client.close());
  await client.connect(transport);
  return { client, inbound, verdicts };
}

function transcript(): string {
  const path = join(dir, "session.jsonl");
  copyFileSync(FIXTURE, path);
  return path;
}

function assistantLine(text: string): string {
  return (
    JSON.stringify({ type: "assistant", isSidechain: false, message: { role: "assistant", content: [{ type: "text", text }] } }) +
    "\n"
  );
}

async function joined(port: FakeDiscordPort) {
  const path = transcript();
  expect(await runHook("start", "sess-e2e", path)).toBe(0);
  const channel = await startChannel();
  await waitFor(() => port.posts.length > 0);
  const threadId = port.posts[0]!.threadId;
  await waitFor(() => port.text(threadId).includes("Hello from the channel"));
  return { ...channel, path, threadId };
}

async function requestPermission(client: McpChannel["client"], requestId: string): Promise<void> {
  await client.notification({
    method: "notifications/claude/channel/permission_request",
    params: { request_id: requestId, tool_name: "Bash", description: "Run the tests", input_preview: "bun test" },
  });
}

describe("bridge end to end", () => {
  test(
    "hook + channel subprocesses create one post and mirror the transcript",
    async () => {
      const port = new FakeDiscordPort(ALICE);
      await startBridge(port);
      const { path, threadId, client } = await joined(port);

      expect(port.posts).toHaveLength(1);
      expect(port.posts[0]!.first.content).toBe("🟢 Session started in `project`");
      expect(client.getServerCapabilities()?.experimental).toEqual({
        "claude/channel": {},
        "claude/channel/permission": {},
      });

      appendFileSync(path, assistantLine("appended during e2e"));
      await waitFor(() => port.text(threadId).includes("appended during e2e"));
      expect(port.posts).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  test(
    "allowlisted thread messages reach the MCP client and replies land in the thread",
    async () => {
      const port = new FakeDiscordPort(ALICE);
      await startBridge(port);
      const { client, inbound, threadId } = await joined(port);

      port.message(threadId, "please run the tests");
      await waitFor(() => inbound.length === 1);
      expect(inbound[0]!.params).toEqual({
        content: "please run the tests",
        meta: { user_id: ALICE.userId, user_name: ALICE.userName, thread_id: threadId },
      });
      for (const key of Object.keys(inbound[0]!.params.meta)) expect(key).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);

      port.message(threadId, "not you", STRANGER);
      await Bun.sleep(100);
      expect(inbound).toHaveLength(1);

      const result = (await client.callTool({ name: "reply", arguments: { text: "all green" } })) as CallToolResult;
      expect(result.isError).toBeFalsy();
      await waitFor(() => port.text(threadId).includes("Claude → you"));
      expect(port.text(threadId)).toContain("**🤖 Claude → you**\nall green");
    },
    TEST_TIMEOUT,
  );

  test(
    "permission requests round trip through buttons for allow and deny",
    async () => {
      const port = new FakeDiscordPort(ALICE);
      await startBridge(port);
      const { client, verdicts, threadId } = await joined(port);

      await requestPermission(client, "r1");
      await waitFor(() => port.prompts(threadId).length === 1);
      const first = port.prompts(threadId)[0]!;
      expect(first.payload.buttons).toEqual([
        { customId: permCustomId("r1", "allow"), label: "Allow", style: "success" },
        { customId: permCustomId("r1", "deny"), label: "Deny", style: "danger" },
      ]);

      const strangerAcks = port.click(threadId, first.messageId, permCustomId("r1", "allow"), STRANGER);
      await waitFor(() => strangerAcks.length === 1);
      expect(strangerAcks[0]!.ephemeral).toBe(true);
      await Bun.sleep(100);
      expect(verdicts).toHaveLength(0);

      port.click(threadId, first.messageId, permCustomId("r1", "allow"));
      await waitFor(() => verdicts.length === 1);
      expect(verdicts[0]!.params).toEqual({ request_id: "r1", behavior: "allow" });

      await requestPermission(client, "r2");
      await waitFor(() => port.prompts(threadId).length === 2);
      const second = port.prompts(threadId)[1]!;
      port.click(threadId, second.messageId, permCustomId("r2", "deny"));
      await waitFor(() => verdicts.length === 2);
      expect(verdicts[1]!.params).toEqual({ request_id: "r2", behavior: "deny" });
    },
    TEST_TIMEOUT,
  );

  test(
    "hook end posts the session ended note",
    async () => {
      const port = new FakeDiscordPort(ALICE);
      await startBridge(port);
      const { path, threadId } = await joined(port);

      expect(await runHook("end", "sess-e2e", path)).toBe(0);
      await waitFor(() => port.text(threadId).includes("🔴 Session ended"));
    },
    TEST_TIMEOUT,
  );

  test(
    "with no daemon the channel stays up and reply returns an error",
    async () => {
      const { client } = await startChannel();
      const first = (await client.callTool({ name: "reply", arguments: { text: "anyone?" } })) as CallToolResult;
      expect(first.isError).toBe(true);
      expect(first.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("not reachable") });

      await Bun.sleep(300);
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toEqual(["reply"]);
      const second = (await client.callTool({ name: "reply", arguments: { text: "still?" } })) as CallToolResult;
      expect(second.isError).toBe(true);
    },
    TEST_TIMEOUT,
  );
});
