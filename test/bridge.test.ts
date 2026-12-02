import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Socket } from "bun";
import type { RegistrySnapshot } from "../src/core/registry.ts";
import { Bridge, NOT_CONNECTED_NOTICE, type BridgeDeps } from "../src/daemon/bridge.ts";
import type { AutocompleteEvent, ButtonEvent, CommandEvent, DiscordPort, SendPayload, ThreadMessageEvent } from "../src/daemon/port.ts";
import { permCustomId, ThreadGoneError } from "../src/daemon/port.ts";
import type { Payload } from "../src/daemon/sendQueue.ts";
import { startSocketServer, type SocketServer } from "../src/daemon/socket.ts";
import { Tailer } from "../src/daemon/tailer.ts";
import { exchange } from "../src/hooks/ask.ts";
import type { Config } from "../src/shared/config.ts";
import { encode, LineDecoder, type Message } from "../src/shared/protocol.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "transcript.jsonl");
const ALLOWED = "111";
const STRANGER = "999";

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await Bun.sleep(5);
  }
}

interface Ack {
  text?: string;
  ephemeral?: boolean;
}

class FakePort implements DiscordPort {
  posts: { title: string; first: Payload; threadId: string }[] = [];
  sends: { threadId: string; payload: SendPayload; messageId: string }[] = [];
  edits: { threadId: string; messageId: string; label: string }[] = [];
  archived: string[] = [];
  typing: string[] = [];
  contentEdits: { threadId: string; messageId: string; content: string }[] = [];
  deleted: string[] = [];
  gone = new Set<string>();
  private deleteCb: ((threadId: string) => void) | undefined;
  private commandCb: ((e: CommandEvent) => void) | undefined;
  private autocompleteCb: ((e: AutocompleteEvent) => void) | undefined;
  private messageCb: ((e: ThreadMessageEvent) => void) | undefined;
  private buttonCb: ((e: ButtonEvent) => void) | undefined;
  private n = 0;

  constructor(private readonly prefix = "t") {}

  async createPost(title: string, first: Payload): Promise<{ threadId: string }> {
    const threadId = `${this.prefix}${++this.n}`;
    this.posts.push({ title, first, threadId });
    return { threadId };
  }
  async send(threadId: string, payload: SendPayload): Promise<{ messageId: string }> {
    if (this.gone.has(threadId)) throw new ThreadGoneError(threadId);
    const messageId = `m${++this.n}`;
    this.sends.push({ threadId, payload, messageId });
    return { messageId };
  }
  async editButtonsResolved(threadId: string, messageId: string, label: string): Promise<void> {
    this.edits.push({ threadId, messageId, label });
  }
  onThreadMessage(cb: (e: ThreadMessageEvent) => void): void {
    this.messageCb = cb;
  }
  onButton(cb: (e: ButtonEvent) => void): void {
    this.buttonCb = cb;
  }
  onThreadDelete(cb: (threadId: string) => void): void {
    this.deleteCb = cb;
  }
  async sendTyping(threadId: string): Promise<void> {
    this.typing.push(threadId);
  }
  async editMessage(threadId: string, messageId: string, content: string): Promise<void> {
    this.contentEdits.push({ threadId, messageId, content });
    const sent = this.sends.find((s) => s.messageId === messageId);
    if (sent) sent.payload = { ...sent.payload, content };
  }
  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    this.deleted.push(messageId);
    this.sends = this.sends.filter((s) => !(s.threadId === threadId && s.messageId === messageId));
  }
  deleteThread(threadId: string): void {
    this.gone.add(threadId);
    this.deleteCb?.(threadId);
  }
  onCommand(cb: (e: CommandEvent) => void): void {
    this.commandCb = cb;
  }
  onAutocomplete(cb: (e: AutocompleteEvent) => void): void {
    this.autocompleteCb = cb;
  }
  command(threadId: string, name: string, options: Record<string, string> = {}, userId = ALLOWED): { text: string; ephemeral?: boolean }[] {
    const replies: { text: string; ephemeral?: boolean }[] = [];
    this.commandCb?.({
      name,
      threadId,
      userId,
      userName: "alice",
      options,
      reply: async (text, ephemeral) => {
        replies.push({ text, ephemeral });
      },
    });
    return replies;
  }
  autocomplete(threadId: string, commandName: string, focused: string, userId = ALLOWED): { name: string; value: string }[][] {
    const out: { name: string; value: string }[][] = [];
    this.autocompleteCb?.({ commandName, threadId, userId, focused, respond: async (c) => void out.push(c) });
    return out;
  }
  async archive(threadId: string): Promise<void> {
    this.archived.push(threadId);
  }
  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  text(threadId: string): string {
    return this.sends
      .filter((s) => s.threadId === threadId)
      .map((s) => s.payload.content ?? "")
      .join("\n");
  }
  message(threadId: string, text: string, userId = ALLOWED): void {
    this.messageCb?.({ threadId, parentId: "forum", userId, userName: "alice", text, messageId: `u${++this.n}` });
  }
  click(threadId: string, messageId: string, customId: string, userId = ALLOWED, values?: string[]): Ack[] {
    const acks: Ack[] = [];
    this.buttonCb?.({
      threadId,
      messageId,
      userId,
      userName: "alice",
      customId,
      ...(values ? { values } : {}),
      ack: async (text, ephemeral) => {
        acks.push({ text, ephemeral });
      },
    });
    return acks;
  }
}

interface Client {
  socket: Socket<undefined>;
  received: Message[];
  send(msg: Message): void;
}

let dir: string;
let config: Config;
let cleanups: (() => void | Promise<void>)[];

beforeEach(() => {
  dir = mkdtempSync("/tmp/cdb-");
  config = {
    token: "x",
    forumChannelId: "forum",
    allowedUserIds: new Set([ALLOWED]),
    stateDir: join(dir, "state"),
    socketPath: join(dir, "state", "b.sock"),
  };
  cleanups = [];
});

afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  rmSync(dir, { recursive: true, force: true });
});

const FAST: BridgeDeps = {
  queue: { maxPerWindow: 1000, windowMs: 10, retryBaseMs: 1 },
  pollIntervalMs: 20,
  endGraceMs: 30,
  persistIntervalMs: 10,
  backfillTurns: 100,
  isAlive: () => false,
  log: () => {},
};

const LIVE: BridgeDeps = { isAlive: (pid) => pid === process.pid };

function persisted(): RegistrySnapshot {
  return JSON.parse(readFileSync(join(config.stateDir, "sessions.json"), "utf8"));
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

async function startBridge(port: FakePort, deps: BridgeDeps = {}) {
  const bridge = new Bridge(config, port, { ...FAST, ...deps });
  const server: SocketServer = await startSocketServer(config.socketPath, bridge.socketHandlers);
  bridge.attachSocket(server);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await bridge.stop(500);
    server.stop();
  };
  cleanups.push(stop);
  return { bridge, server, stop };
}

async function connect(): Promise<Client> {
  const received: Message[] = [];
  const decoder = new LineDecoder();
  const socket = await Bun.connect({
    unix: config.socketPath,
    socket: {
      data(_s, chunk) {
        received.push(...decoder.push(chunk));
      },
    },
  });
  cleanups.push(() => void socket.end());
  return { socket, received, send: (msg) => void socket.write(encode(msg)) };
}

async function hookStart(sessionId: string, pid: number, transcriptPath: string, cwd = "/home/user/project") {
  const c = await connect();
  c.send({ type: "hook_session_start", session_id: sessionId, transcript_path: transcriptPath, cwd, claude_pid: pid });
  c.socket.end();
}

async function hookEnd(sessionId: string) {
  const c = await connect();
  c.send({ type: "hook_session_end", session_id: sessionId });
  c.socket.end();
}

async function channel(pid: number): Promise<Client> {
  const c = await connect();
  c.send({ type: "channel_hello", claude_pid: pid });
  return c;
}

function transcript(name: string): string {
  const path = join(dir, `${name}.jsonl`);
  copyFileSync(FIXTURE, path);
  return path;
}

function userLine(content: string): string {
  return JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content } }) + "\n";
}

function assistantLine(text: string): string {
  return (
    JSON.stringify({ type: "assistant", isSidechain: false, message: { role: "assistant", content: [{ type: "text", text }] } }) +
    "\n"
  );
}

async function joined(port: FakePort, sessionId: string, pid: number, path: string): Promise<{ client: Client; threadId: string }> {
  const before = port.posts.length;
  await hookStart(sessionId, pid, path);
  const client = await channel(pid);
  await waitFor(() => port.posts.length > before);
  const threadId = port.posts[port.posts.length - 1]!.threadId;
  return { client, threadId };
}

describe("Bridge", () => {
  test("creates a post on join, persists it, and mirrors the transcript from the start", async () => {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    const { threadId } = await joined(port, "sess-a", 4001, path);

    expect(port.posts).toHaveLength(1);
    expect(port.posts[0]!.title).toStartWith("project · ");
    expect(port.posts[0]!.first.content).toBe("🟢 Session started in `project`");
    expect(persisted()).toMatchObject({
      threads: { "sess-a": threadId },
      hooks: [{ sessionId: "sess-a", transcriptPath: path, cwd: "/home/user/project", claudePid: 4001 }],
    });

    await waitFor(() => port.text(threadId).includes("Hello from the channel"));
    const text = port.text(threadId);
    expect(text).toContain("**🧑 You**\nPlease list the files in the project.");
    expect(text).toContain("**🤖 Claude**\nHere is a short placeholder answer.");
    expect(text).toContain("**💬 You (Discord)**\nHello from the channel");

    appendFileSync(path, assistantLine("appended later"));
    await waitFor(() => port.text(threadId).includes("appended later"));
    expect(port.posts).toHaveLength(1);
  });

  test("two concurrent sessions are isolated, whichever half arrives first", async () => {
    const port = new FakePort();
    await startBridge(port);
    const pathA = transcript("a");
    const pathB = transcript("b");

    await hookStart("sess-a", 4001, pathA);
    const clientA = await channel(4001);
    const clientB = await channel(4002);
    await hookStart("sess-b", 4002, pathB, "/work/other");
    await waitFor(() => port.posts.length === 2);
    const threadA = port.posts.find((p) => p.title.startsWith("project"))!.threadId;
    const threadB = port.posts.find((p) => p.title.startsWith("other"))!.threadId;
    expect(threadA).not.toBe(threadB);

    await waitFor(() => port.text(threadA).includes("Hello from the channel") && port.text(threadB).includes("Hello from the channel"));
    appendFileSync(pathA, assistantLine("only in A"));
    appendFileSync(pathB, assistantLine("only in B"));
    await waitFor(() => port.text(threadA).includes("only in A") && port.text(threadB).includes("only in B"));
    expect(port.text(threadA)).not.toContain("only in B");
    expect(port.text(threadB)).not.toContain("only in A");

    port.message(threadB, "to B");
    await waitFor(() => clientB.received.length > 0);
    expect(clientB.received[0]).toMatchObject({ type: "inbound", content: "to B" });
    expect(clientA.received).toHaveLength(0);
  });

  test("reuses the persisted thread in a fresh bridge and tails from the end", async () => {
    const path = transcript("a");
    const first = new FakePort("first-");
    const run1 = await startBridge(first);
    const { threadId } = await joined(first, "sess-a", 4001, path);
    await waitFor(() => first.text(threadId).includes("Hello from the channel"));
    await run1.stop();

    const second = new FakePort("second-");
    await startBridge(second);
    await hookStart("sess-a", 4001, path);
    await channel(4001);
    await waitFor(() => second.text(threadId).includes("Session resumed"));
    appendFileSync(path, assistantLine("after restart"));
    await waitFor(() => second.text(threadId).includes("after restart"));

    expect(second.posts).toHaveLength(0);
    expect(second.sends.every((s) => s.threadId === threadId)).toBe(true);
    expect(second.text(threadId)).not.toContain("Please list the files");
  });

  test("duplicate joins for one session create only one post", async () => {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    await hookStart("sess-a", 4001, path);
    await channel(4001);
    await channel(4001);
    await hookStart("sess-a", 4001, path);
    await waitFor(() => port.text("t1").includes("Hello from the channel"));
    await Bun.sleep(50);
    expect(port.posts).toHaveLength(1);
  });

  test("injects allowlisted thread messages and skips their transcript echo", async () => {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    const { client, threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));

    port.message(threadId, "  run   the tests ");
    await waitFor(() => client.received.length === 1);
    expect(client.received[0]).toEqual({
      type: "inbound",
      content: "  run   the tests ",
      meta: { user_id: ALLOWED, user_name: "alice", thread_id: threadId },
    });

    appendFileSync(path, userLine('<channel source="discord" user_id="111">run the tests</channel>'));
    appendFileSync(path, userLine('<channel source="discord">typed elsewhere</channel>'));
    appendFileSync(path, assistantLine("sentinel"));
    await waitFor(() => port.text(threadId).includes("sentinel"));
    const text = port.text(threadId);
    expect(text).not.toContain("run the tests");
    expect(text).toContain("**💬 You (Discord)**\ntyped elsewhere");
  });

  test("ignores non-allowlisted messages and notifies once for threads without a live session", async () => {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    const { client, threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));
    const sendsBefore = port.sends.length;

    port.message(threadId, "let me in", STRANGER);
    port.message("orphan", "anyone there?", STRANGER);
    await Bun.sleep(50);
    expect(client.received).toHaveLength(0);
    expect(port.sends.length).toBe(sendsBefore);

    port.message("orphan", "anyone there?");
    port.message("orphan", "hello?");
    await waitFor(() => port.text("orphan").includes(NOT_CONNECTED_NOTICE));
    await Bun.sleep(30);
    expect(port.text("orphan").split(NOT_CONNECTED_NOTICE)).toHaveLength(2);
  });

  test("renders channel replies with a distinct prefix and neutralized mentions", async () => {
    const port = new FakePort();
    await startBridge(port);
    const { client, threadId } = await joined(port, "sess-a", 4001, transcript("a"));
    client.send({ type: "reply", text: "done @everyone <@123>" });
    await waitFor(() => port.text(threadId).includes("Claude → you"));
    expect(port.text(threadId)).toContain("**🤖 Claude → you**\ndone @​everyone <@​123>");
  });

  test("permission allow and deny round trip through buttons", async () => {
    const port = new FakePort();
    await startBridge(port);
    const { client, threadId } = await joined(port, "sess-a", 4001, transcript("a"));

    client.send({
      type: "permission_request",
      request_id: "r1",
      tool_name: "Bash",
      description: "Run the tests",
      input_preview: "bun test @here",
    });
    await waitFor(() => port.sends.some((s) => s.payload.buttons));
    const prompt = port.sends.find((s) => s.payload.buttons)!;
    expect(prompt.threadId).toBe(threadId);
    expect(prompt.payload.content).toBe("🔐 Permission needed: `Bash`\nRun the tests\n```\nbun test @​here\n```");
    expect(prompt.payload.buttons).toEqual([
      { customId: permCustomId("r1", "allow"), label: "Allow", style: "success" },
      { customId: permCustomId("r1", "deny"), label: "Deny", style: "danger" },
    ]);

    const strangerAcks = port.click(threadId, prompt.messageId, permCustomId("r1", "allow"), STRANGER);
    await waitFor(() => strangerAcks.length === 1);
    expect(strangerAcks[0]!.ephemeral).toBe(true);
    await Bun.sleep(20);
    expect(client.received).toHaveLength(0);
    expect(port.edits).toHaveLength(0);

    const acks = port.click(threadId, prompt.messageId, permCustomId("r1", "allow"));
    await waitFor(() => port.edits.length === 1);
    expect(client.received).toEqual([{ type: "permission_verdict", request_id: "r1", behavior: "allow" }]);
    expect(acks).toEqual([{ text: undefined, ephemeral: undefined }]);
    expect(port.edits[0]).toEqual({ threadId, messageId: prompt.messageId, label: "✅ Allowed by alice" });

    const late = port.click(threadId, prompt.messageId, permCustomId("r1", "deny"));
    await waitFor(() => late.length === 1);
    expect(late[0]).toEqual({ text: "This request was already answered.", ephemeral: true });
    expect(client.received).toHaveLength(1);

    client.send({ type: "permission_request", request_id: "r2", tool_name: "Write", description: "", input_preview: "" });
    await waitFor(() => port.sends.filter((s) => s.payload.buttons).length === 2);
    const second = port.sends.filter((s) => s.payload.buttons)[1]!;
    port.click(threadId, second.messageId, permCustomId("r2", "deny"));
    await waitFor(() => port.edits.length === 2);
    expect(client.received[1]).toEqual({ type: "permission_verdict", request_id: "r2", behavior: "deny" });
    expect(port.edits[1]).toEqual({ threadId, messageId: second.messageId, label: "❌ Denied by alice" });
  });

  test("session end posts a note, stops mirroring and expires pending prompts", async () => {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    const { client, threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));

    client.send({ type: "permission_request", request_id: "r1", tool_name: "Bash", description: "x", input_preview: "ls" });
    await waitFor(() => port.sends.some((s) => s.payload.buttons));
    const prompt = port.sends.find((s) => s.payload.buttons)!;

    await hookEnd("sess-a");
    await waitFor(() => port.text(threadId).includes("🔴 Session ended"));
    await waitFor(() => port.edits.length === 1);
    expect(port.edits[0]).toEqual({ threadId, messageId: prompt.messageId, label: "⌛ Expired" });
    expect(port.archived).toHaveLength(0);

    appendFileSync(path, assistantLine("after end"));
    port.message(threadId, "still there?");
    await waitFor(() => port.text(threadId).includes(NOT_CONNECTED_NOTICE));
    await Bun.sleep(60);
    expect(port.text(threadId)).not.toContain("after end");
    expect(client.received).toHaveLength(0);
  });

  test("channel disconnect ends the session but hook connections closing do not", async () => {
    const port = new FakePort();
    await startBridge(port);
    const { client, threadId } = await joined(port, "sess-a", 4001, transcript("a"));
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));

    await hookStart("sess-a", 4001, join(dir, "a.jsonl"));
    await Bun.sleep(60);
    expect(port.text(threadId)).not.toContain("Session");

    client.socket.end();
    await waitFor(() => port.text(threadId).includes("🔌 Session disconnected"));
  });

  test("a rebind in the same claude process keeps the post and routes to the new session", async () => {
    const port = new FakePort();
    await startBridge(port);
    const { client, threadId } = await joined(port, "sess-a", 4001, transcript("a"));
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));

    const pathB = join(dir, "b.jsonl");
    writeFileSync(pathB, userLine("first prompt of b"));
    await hookStart("sess-b", 4001, pathB);
    await waitFor(() => port.text(threadId).includes("first prompt of b"));
    expect(port.posts).toHaveLength(1);
    expect(port.text(threadId)).toContain("🔁 Switched to session `sess-b`");
    expect(port.text(threadId)).not.toContain("🔴 Session ended");

    port.message(threadId, "to new session");
    await waitFor(() => client.received.length === 1);
    expect(client.received[0]).toMatchObject({ type: "inbound", content: "to new session" });
  });

  test("a fresh bridge restores a live session on channel hello alone and posts downtime lines once", async () => {
    const path = transcript("a");
    const first = new FakePort("first-");
    const run1 = await startBridge(first);
    const { threadId } = await joined(first, "sess-a", process.pid, path);
    appendFileSync(path, assistantLine("before stop"));
    await waitFor(() => first.text(threadId).includes("before stop"));
    const half = assistantLine("split across restart");
    appendFileSync(path, half.slice(0, 20));
    await Bun.sleep(60);
    await run1.stop();
    const sizeBeforePartial = statSync(path).size - 20;
    expect(persisted().hooks).toEqual([
      { sessionId: "sess-a", transcriptPath: path, cwd: "/home/user/project", claudePid: process.pid, offset: sizeBeforePartial },
    ]);

    appendFileSync(path, half.slice(20));
    appendFileSync(path, assistantLine("during downtime"));
    const second = new FakePort("second-");
    await startBridge(second, LIVE);
    await channel(process.pid);
    await waitFor(() => second.text(threadId).includes("during downtime"));
    appendFileSync(path, assistantLine("after restart"));
    await waitFor(() => second.text(threadId).includes("after restart"));
    await Bun.sleep(60);

    const text = second.text(threadId);
    expect(second.posts).toHaveLength(0);
    expect(second.sends.every((s) => s.threadId === threadId)).toBe(true);
    expect(text).toStartWith("🟢 Bridge reconnected");
    expect(text).not.toContain("Session resumed");
    expect(text).not.toContain("before stop");
    expect(text).not.toContain("Please list the files");
    expect(occurrences(text, "split across restart")).toBe(1);
    expect(occurrences(text, "during downtime")).toBe(1);
    expect(occurrences(text, "after restart")).toBe(1);
  });

  test("a fresh bridge prunes sessions whose claude pid is dead", async () => {
    const path = transcript("a");
    const first = new FakePort("first-");
    const run1 = await startBridge(first);
    const { threadId } = await joined(first, "sess-a", process.pid, path);
    await waitFor(() => first.text(threadId).includes("Hello from the channel"));
    await run1.stop();
    expect(persisted().hooks).toHaveLength(1);

    const second = new FakePort("second-");
    await startBridge(second);
    expect(persisted()).toEqual({ threads: { "sess-a": threadId }, hooks: [] });
    await channel(process.pid);
    appendFileSync(path, assistantLine("unseen"));
    await Bun.sleep(100);
    expect(second.posts).toHaveLength(0);
    expect(second.sends).toHaveLength(0);
  });

  test("session end leaves no restorable entry", async () => {
    const path = transcript("a");
    const first = new FakePort("first-");
    const run1 = await startBridge(first);
    const { threadId } = await joined(first, "sess-a", process.pid, path);
    await waitFor(() => first.text(threadId).includes("Hello from the channel"));
    await hookEnd("sess-a");
    await waitFor(() => first.text(threadId).includes("🔴 Session ended"));
    expect(persisted().hooks).toEqual([]);
    await run1.stop();
    expect(persisted()).toEqual({ threads: { "sess-a": threadId }, hooks: [] });

    const second = new FakePort("second-");
    await startBridge(second, LIVE);
    await channel(process.pid);
    await Bun.sleep(100);
    expect(second.posts).toHaveLength(0);
    expect(second.sends).toHaveLength(0);
  });

  test("a channel that reconnects after its tailer stopped mirrors lines written while disconnected", async () => {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    const { client, threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));
    client.socket.end();
    await waitFor(() => port.text(threadId).includes("🔌 Session disconnected"));

    appendFileSync(path, assistantLine("while disconnected"));
    await Bun.sleep(60);
    await channel(4001);
    await waitFor(() => port.text(threadId).includes("while disconnected"));
    await Bun.sleep(60);
    const text = port.text(threadId);
    expect(text).toContain("🟢 Session resumed");
    expect(occurrences(text, "while disconnected")).toBe(1);
    expect(occurrences(text, "Hello from the channel")).toBe(1);
    expect(port.posts).toHaveLength(1);
  });
});

describe("Bridge deleted posts and status line", () => {
  test("a deleted post is replaced on the session's next output, and replies route to it", async () => {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    const { client, threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));

    port.deleteThread(threadId);
    await Bun.sleep(60);
    expect(port.posts).toHaveLength(1);
    expect(persisted().threads?.["sess-a"]).toBeUndefined();

    appendFileSync(path, assistantLine("after delete"));
    await waitFor(() => port.posts.length === 2);
    const next = port.posts[1]!.threadId;
    expect(port.posts[1]!.first.content).toContain("previous post was deleted");
    await waitFor(() => port.text(next).includes("after delete"));
    await waitFor(() => persisted().threads?.["sess-a"] === next);

    port.message(next, "into the new post");
    await waitFor(() => client.received.length === 1);
    expect(client.received[0]).toMatchObject({ type: "inbound", content: "into the new post" });
  });

  test("a message that fails because the post is gone moves to the replacement post", async () => {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    const { threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));

    port.gone.add(threadId);
    appendFileSync(path, assistantLine("not lost"));
    await waitFor(() => port.posts.length === 2);
    await waitFor(() => port.text(port.posts[1]!.threadId).includes("not lost"));
  });

  test("shows a status line while a turn runs and a footer when it ends", async () => {
    const port = new FakePort();
    await startBridge(port, { status: { footerAfterMs: 0, random: () => 0 } });
    const path = transcript("a");
    const { threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));
    expect(port.text(threadId)).not.toContain("✻");

    appendFileSync(path, userLine("do the thing"));
    await waitFor(() => port.text(threadId).includes("✻ Thinking…"));
    expect(port.typing).toContain(threadId);

    appendFileSync(path, JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 65_000 }) + "\n");
    await waitFor(() => port.text(threadId).includes("✻ Thought for 1m 5s"));
    expect(port.text(threadId)).not.toContain("✻ Thinking…");
  });
});

describe("Bridge slash commands", () => {
  test("/skill autocompletes from the session's listing and injects a run request", async () => {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    const { client, threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));
    appendFileSync(
      path,
      JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content: "- self-review: Review the diff\n- harness:plan: Plan" } }) +
        "\n",
    );

    const choices = port.autocomplete(threadId, "skill", "rev");
    await waitFor(() => choices.length === 1);
    expect(choices[0]).toEqual([{ name: "/self-review — Review the diff", value: "self-review" }]);

    const replies = port.command(threadId, "skill", { name: "self-review", args: "quick" });
    await waitFor(() => client.received.length === 1);
    expect(client.received[0]).toMatchObject({
      type: "inbound",
      content: "Run the /self-review skill with these arguments: quick.",
    });
    await waitFor(() => replies.length === 1);
    expect(replies[0]).toEqual({ text: "▶️ **/self-review** quick", ephemeral: undefined });
  });

  test("/status and /sessions describe live sessions; strangers are refused", async () => {
    const port = new FakePort();
    await startBridge(port);
    const { threadId } = await joined(port, "sess-a", 4001, transcript("a"));
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));

    const status = port.command(threadId, "status");
    await waitFor(() => status.length === 1);
    expect(status[0]?.text).toContain("`project` · 💤 idle");
    expect(status[0]?.text).toContain("last prompt from Discord");
    expect(status[0]?.ephemeral).toBe(true);

    const sessions = port.command("elsewhere", "sessions");
    await waitFor(() => sessions.length === 1);
    expect(sessions[0]?.text).toBe(`• <#${threadId}> — \`project\` · 💤 idle`);

    const outside = port.command("elsewhere", "status");
    await waitFor(() => outside.length === 1);
    expect(outside[0]?.text).toContain("no live session");

    const stranger = port.command(threadId, "status", {}, "999");
    await waitFor(() => stranger.length === 1);
    expect(stranger[0]?.text).toContain("not allowed");
  });
});

describe("Bridge subagents", () => {
  test("mirrors a subagent's tool calls and posts its report when it finishes", async () => {
    const port = new FakePort();
    await startBridge(port);
    const { threadId } = await joined(port, "sess-a", 4001, transcript("a"));
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));

    const sub = join(dir, "sess-a", "subagents");
    mkdirSync(sub, { recursive: true });
    const metaPath = join(sub, "agent-x1.meta.json");
    writeFileSync(metaPath, JSON.stringify({ agentType: "harness:harness-verifier", description: "Verify P1", finished: false }));
    const tool = (name: string, input: unknown, ts: string) =>
      JSON.stringify({
        isSidechain: true,
        type: "assistant",
        timestamp: ts,
        message: { role: "assistant", content: [{ type: "tool_use", id: `t-${name}`, name, input }] },
      }) + "\n";
    writeFileSync(join(sub, "agent-x1.jsonl"), tool("Read", { file_path: "/a/b.ts" }, "2026-01-01T00:00:00Z"));
    await waitFor(() => port.text(threadId).includes("-# ↳ 🤖 *Verify P1* · 📄 **Read** `/a/b.ts`"));

    appendFileSync(join(sub, "agent-x1.jsonl"), tool("SubagentHandback", { message: "Verdict: PASS" }, "2026-01-01T00:01:30Z"));
    writeFileSync(metaPath, JSON.stringify({ agentType: "harness:harness-verifier", description: "Verify P1", finished: true }));
    await waitFor(() => port.text(threadId).includes("**✅ harness-verifier finished** · Verify P1 · 1m 30s\nVerdict: PASS"));
  });
});

describe("Bridge AskUserQuestion", () => {
  const QUESTIONS = [
    { question: "Approve?", header: "Test", multiSelect: false, options: [{ label: "Approve" }, { label: "Reject" }] },
  ];

  function askMessages(port: FakePort, threadId: string) {
    return port.sends.filter((m) => m.threadId === threadId && (m.payload.buttons?.length || m.payload.select));
  }

  async function askFromDiscordSession() {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    const { threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));
    const hook = await connect();
    hook.send({ type: "ask_request", request_id: "q1", session_id: "sess-a", questions: QUESTIONS });
    await waitFor(() => askMessages(port, threadId).length === 1);
    return { port, threadId, hook, path };
  }

  test("asks in Discord when the last prompt came from there, and returns the clicked label", async () => {
    const { port, threadId, hook } = await askFromDiscordSession();
    const msg = askMessages(port, threadId)[0]!;
    expect(msg.payload.content).toContain("🗳️ **Test: Approve?**");
    expect(msg.payload.buttons?.map((b) => b.label)).toEqual(["Approve", "Reject", "Answer in terminal"]);

    port.click(threadId, msg.messageId, "ask:q1:0:1");
    await waitFor(() => hook.received.length === 1);
    expect(hook.received[0]).toEqual({ type: "ask_answer", request_id: "q1", answers: { "Approve?": "Reject" } });
    await waitFor(() => port.edits.some((e) => e.label.includes("✅ Reject")));

    const late = port.click(threadId, msg.messageId, "ask:q1:0:0");
    await waitFor(() => late.length === 1);
    expect(late[0]?.text).toContain("already answered");
  });

  test("falls back to the terminal at once when the last prompt was typed there", async () => {
    const port = new FakePort();
    await startBridge(port);
    const path = transcript("a");
    const { threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));
    appendFileSync(path, userLine("typed in the terminal"));
    await waitFor(() => port.text(threadId).includes("typed in the terminal"));

    const hook = await connect();
    hook.send({ type: "ask_request", request_id: "q2", session_id: "sess-a", questions: QUESTIONS });
    await waitFor(() => hook.received.length === 1);
    expect(hook.received[0]).toEqual({ type: "ask_answer", request_id: "q2" });
    expect(askMessages(port, threadId)).toHaveLength(0);
  });

  test("a typed message answers the question instead of becoming a prompt", async () => {
    const { port, threadId, hook } = await askFromDiscordSession();
    port.message(threadId, "maybe later");
    await waitFor(() => hook.received.length === 1);
    expect(hook.received[0]).toEqual({ type: "ask_answer", request_id: "q1", answers: { "Approve?": "maybe later" } });
  });

  test("the terminal button hands the question back to the terminal", async () => {
    const first = await askFromDiscordSession();
    const msg = askMessages(first.port, first.threadId)[0]!;
    first.port.click(first.threadId, msg.messageId, "ask:q1:term");
    await waitFor(() => first.hook.received.length === 1);
    expect(first.hook.received[0]).toEqual({ type: "ask_answer", request_id: "q1" });
    await waitFor(() => first.port.edits.some((e) => e.label.includes("Moved to the terminal")));
  });

  test("the real hook exchange round-trips through the daemon socket", async () => {
    const port = new FakePort();
    await startBridge(port);
    const { threadId } = await joined(port, "sess-a", 4001, transcript("a"));
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));
    const line = encode({ type: "ask_request", request_id: "q9", session_id: "sess-a", questions: QUESTIONS });
    const pending = exchange(config.socketPath, line, "q9", 3000);
    await waitFor(() => askMessages(port, threadId).length === 1);
    port.click(threadId, askMessages(port, threadId)[0]!.messageId, "ask:q9:0:0");
    expect(await pending).toEqual({ type: "ask_answer", request_id: "q9", answers: { "Approve?": "Approve" } });
  });

  test("a hook that goes away resolves the buttons", async () => {
    const { port, hook } = await askFromDiscordSession();
    hook.socket.end();
    await waitFor(() => port.edits.some((e) => e.label.includes("Answered in the terminal")));
  });

  test("multi-select questions use a select menu and join the labels", async () => {
    const port = new FakePort();
    await startBridge(port);
    const { threadId } = await joined(port, "sess-a", 4001, transcript("a"));
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));
    const hook = await connect();
    hook.send({
      type: "ask_request",
      request_id: "q3",
      session_id: "sess-a",
      questions: [{ question: "Which?", multiSelect: true, options: [{ label: "A" }, { label: "B" }, { label: "C" }] }],
    });
    await waitFor(() => askMessages(port, threadId).length === 1);
    const msg = askMessages(port, threadId)[0]!;
    expect(msg.payload.select).toMatchObject({ customId: "ask:q3:0:sel", minValues: 1, maxValues: 3 });
    port.click(threadId, msg.messageId, "ask:q3:0:sel", ALLOWED, ["0", "2"]);
    await waitFor(() => hook.received.length === 1);
    expect(hook.received[0]).toEqual({ type: "ask_answer", request_id: "q3", answers: { "Which?": "A, C" } });
  });
});

describe("Bridge history backfill", () => {
  test("a new post mirrors only the last N prompts of existing history", async () => {
    const port = new FakePort();
    await startBridge(port, { backfillTurns: 1 });
    const path = join(dir, "long.jsonl");
    writeFileSync(path, [userLine("old one"), assistantLine("old answer"), userLine("latest prompt"), assistantLine("latest answer")].join(""));
    const { threadId } = await joined(port, "sess-a", 4001, path);
    await waitFor(() => port.text(threadId).includes("latest answer"));
    const text = port.text(threadId);
    expect(text).toContain("⏪ Earlier history not shown");
    expect(text).not.toContain("old one");
    expect(text).not.toContain("old answer");
  });

  test("an end then start in the same process keeps the post without an end note", async () => {
    const port = new FakePort();
    await startBridge(port);
    const { threadId } = await joined(port, "sess-a", 4001, transcript("a"));
    await waitFor(() => port.text(threadId).includes("Hello from the channel"));
    const c = await connect();
    c.send({ type: "hook_session_end", session_id: "sess-a" });
    const pathB = join(dir, "b.jsonl");
    writeFileSync(pathB, "");
    await hookStart("sess-b", 4001, pathB);
    await waitFor(() => port.text(threadId).includes("🔁 Switched"));
    await Bun.sleep(80);
    expect(port.posts).toHaveLength(1);
    expect(port.text(threadId)).not.toContain("🔴 Session ended");
  });
});

describe("Tailer offsets", () => {
  async function collect(path: string, from: number): Promise<{ t: Tailer; lines: string[] }> {
    const lines: string[] = [];
    const t = new Tailer(path, (l) => lines.push(l), { from, pollIntervalMs: 20 });
    cleanups.push(() => t.stop());
    await t.start();
    return { t, lines };
  }

  test("a numeric start resumes at that byte and lineEnd excludes a buffered partial line", async () => {
    const path = join(dir, "t.jsonl");
    writeFileSync(path, "aé\nbb\ncc");
    const { t, lines } = await collect(path, 4);
    expect(lines).toEqual(["bb"]);
    expect(t.lineEnd).toBe(7);
    expect(t.position).toBe(9);
    appendFileSync(path, "\n");
    await waitFor(() => lines.length === 2);
    expect(lines).toEqual(["bb", "cc"]);
    expect(t.lineEnd).toBe(10);
  });

  test("a numeric start past the end of a shrunken file resets to 0", async () => {
    const path = join(dir, "t.jsonl");
    writeFileSync(path, "x\n");
    const { t, lines } = await collect(path, 100);
    expect(lines).toEqual(["x"]);
    expect(t.lineEnd).toBe(2);
  });
});
