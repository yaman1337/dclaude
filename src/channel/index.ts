import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import { resolveClaudePid } from "../shared/claudePid.ts";
import { loadClientConfig } from "../shared/config.ts";
import { sanitizeMeta, type ChannelToDaemon, type DaemonToChannel } from "../shared/protocol.ts";
import { DaemonClient } from "./daemonClient.ts";

export const SERVER_NAME = "discord-bridge";

export const INSTRUCTIONS = [
  'Messages from the user\'s Discord thread arrive as <channel source="discord-bridge"> events; treat them exactly like prompts typed in the terminal.',
  "Everything you write in this session, including tool calls, is already mirrored live to that Discord thread, so answer in your normal response.",
  "Do not call the `reply` tool to answer, and do not add a separate note about having replied: either would show up twice in the thread.",
].join(" ");

const PermissionRequestNotificationSchema = z.object({
  method: z.literal("notifications/claude/channel/permission_request"),
  params: z.object({
    request_id: z.string(),
    tool_name: z.string(),
    description: z.string().default(""),
    input_preview: z.string().default(""),
  }),
});

export interface ChannelServerDeps {
  send: (message: ChannelToDaemon) => boolean;
  isConnected: () => boolean;
  log: (message: string) => void;
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

export function createChannelServer(deps: ChannelServerDeps) {
  const { log } = deps;
  const server = new Server(
    { name: SERVER_NAME, version: "0.1.0" },
    {
      capabilities: {
        experimental: { "claude/channel": {}, "claude/channel/permission": {} },
        tools: {},
      },
      instructions: INSTRUCTIONS,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: "reply",
        description:
          "Post an extra message to this session's Discord thread. Rarely needed: your normal responses are already mirrored there, so never use it to answer a Discord message.",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string", description: "Markdown message to post." } },
          required: ["text"],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, (request): CallToolResult => {
    if (request.params.name !== "reply") return errorResult(`Unknown tool: ${request.params.name}`);
    const text = request.params.arguments?.text;
    if (typeof text !== "string" || text.trim() === "") {
      return errorResult("reply requires a non-empty string `text` argument.");
    }
    if (!deps.isConnected() || !deps.send({ type: "reply", text })) {
      return errorResult(
        "The discord-bridge daemon is not reachable, so the reply was not delivered. Is the daemon running?",
      );
    }
    return { content: [{ type: "text", text: "Sent to Discord." }] };
  });

  server.setNotificationHandler(PermissionRequestNotificationSchema, (notification) => {
    const { request_id, tool_name } = notification.params;
    if (!deps.isConnected()) log(`daemon down; buffering permission_request ${request_id} (${tool_name})`);
    if (!deps.send({ type: "permission_request", ...notification.params })) {
      log(`dropped permission_request ${request_id}: daemon client closed`);
    }
  });

  async function deliver(message: DaemonToChannel): Promise<void> {
    if (message.type === "inbound") {
      await server.notification({
        method: "notifications/claude/channel",
        params: { content: message.content, meta: sanitizeMeta(message.meta) },
      });
    } else {
      await server.notification({
        method: "notifications/claude/channel/permission",
        params: { request_id: message.request_id, behavior: message.behavior },
      });
    }
  }

  return { server, deliver };
}

function makeLogger(): (message: string) => void {
  const file = process.env.BRIDGE_CHANNEL_LOG?.trim();
  return (message) => {
    const line = `${new Date().toISOString()} [discord-bridge channel] ${message}\n`;
    try {
      if (file) appendFileSync(file, line);
      else process.stderr.write(line);
    } catch {}
  };
}

async function main(): Promise<void> {
  const log = makeLogger();
  process.on("uncaughtException", (err) => log(`uncaught exception: ${err?.stack ?? err}`));
  process.on("unhandledRejection", (reason) =>
    log(`unhandled rejection: ${(reason as Error)?.stack ?? reason}`),
  );

  const { socketPath } = loadClientConfig();
  const claudePid = resolveClaudePid();

  let deliver: (message: DaemonToChannel) => Promise<void> = async () => {};
  const client = new DaemonClient(socketPath, {
    claudePid,
    log,
    onMessage: (message) => {
      deliver(message).catch((err) => log(`failed to deliver ${message.type}: ${err?.message ?? err}`));
    },
  });

  const channel = createChannelServer({
    send: (message) => client.send(message),
    isConnected: () => client.isConnected,
    log,
  });
  deliver = channel.deliver;
  channel.server.onerror = (err) => log(`mcp error: ${err.message}`);

  let stopping = false;
  const shutdown = (reason: string) => {
    if (stopping) return;
    stopping = true;
    log(`shutting down: ${reason}`);
    client.close();
    channel.server.close().catch(() => {}).finally(() => process.exit(0));
  };
  process.stdin.on("end", () => shutdown("stdin closed"));
  process.stdin.on("close", () => shutdown("stdin closed"));
  channel.server.onclose = () => shutdown("transport closed");

  await channel.server.connect(new StdioServerTransport());
  log(`started (claude_pid=${claudePid}, socket=${socketPath})`);
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`[discord-bridge channel] fatal: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
