import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Registry, type JoinEvent, type RegistryOptions, type RegistrySnapshot } from "../core/registry.ts";
import { chunkText, neutralizeMentions, threadTitle, TranscriptRenderer } from "../core/render.ts";
import { parseLine, type TranscriptEvent } from "../core/transcript.ts";
import { isAllowed, type Config } from "../shared/config.ts";
import { sanitizeMeta, type Message, type PermissionRequest } from "../shared/protocol.ts";
import { parsePermCustomId, permCustomId, ThreadGoneError, type ButtonEvent, type DiscordPort, type ThreadMessageEvent } from "./port.ts";
import { SendQueue, type Payload, type SendQueueOptions } from "./sendQueue.ts";
import { StatusLine, type StatusOptions } from "./status.ts";
import type { SocketHandlers, SocketServer } from "./socket.ts";
import { Tailer } from "./tailer.ts";
import { backfillStart } from "./backfill.ts";

export interface BridgeDeps {
  queue?: SendQueueOptions;
  registry?: RegistryOptions;
  pollIntervalMs?: number;
  /** Delay before a session's tailer is stopped, so the final transcript lines still get mirrored. */
  endGraceMs?: number;
  noticeIntervalMs?: number;
  permIdleTimeoutMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
  /** Liveness check for persisted Claude pids; dead ones are pruned at startup. */
  isAlive?: (pid: number) => boolean;
  persistIntervalMs?: number;
  /** User turns of existing history mirrored into a new post; older history is skipped. */
  backfillTurns?: number;
  status?: StatusOptions;
}

interface LiveSession {
  sessionId: string;
  claudePid: number;
  cwd: string;
  /** Settles once the first post exists and the tailer has caught up. */
  ready: Promise<string | undefined>;
  threadId?: string;
  tailer?: Tailer;
  ending?: { note: string; timer: ReturnType<typeof setTimeout> };
  status: StatusLine;
  /** Lines replayed on attach are history; only later lines drive the status line. */
  caughtUp: boolean;
  /** Set while a replacement post for a deleted one is being created. */
  reopening?: Promise<string | undefined>;
  /** Payloads waiting for a replacement post. */
  buffer: Payload[];
}

interface PendingPermission {
  sessionId: string;
  threadId: string;
  messageId: string;
}

const DESCRIPTION_LIMIT = 300;
const PREVIEW_LIMIT = 1200;
const ZWSP = "​";

export const NOT_CONNECTED_NOTICE = "⚠️ This session isn't connected; message not delivered.";

function defaultLog(msg: string): void {
  console.error(`${new Date().toISOString()} ${msg}`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function permissionContent(req: PermissionRequest): string {
  const tool = req.tool_name.replace(/`/g, "ˋ").replace(/\n/g, " ");
  const preview = truncate(req.input_preview, PREVIEW_LIMIT).replace(/```/g, `\`${ZWSP}\`\``);
  const lines = [`🔐 Permission needed: \`${tool}\``];
  if (req.description.trim()) lines.push(truncate(req.description, DESCRIPTION_LIMIT));
  if (preview.trim()) lines.push("```", preview, "```");
  return neutralizeMentions(lines.join("\n"));
}

export class Bridge {
  readonly registry: Registry;
  readonly queue: SendQueue;
  readonly socketHandlers: SocketHandlers;
  private socket: Pick<SocketServer, "send"> | undefined;
  private readonly live = new Map<string, LiveSession>();
  private readonly pending = new Map<string, PendingPermission>();
  private readonly renderers = new Map<string, TranscriptRenderer>();
  private readonly noticeAt = new Map<string, number>();
  private readonly statePath: string;
  private readonly pollIntervalMs: number;
  private readonly endGraceMs: number;
  private readonly noticeIntervalMs: number;
  private readonly permIdleTimeoutMs: number;
  private readonly persistIntervalMs: number;
  private readonly backfillTurns: number;
  private readonly statusOptions: StatusOptions;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private stopped = false;

  constructor(
    private readonly config: Config,
    private readonly port: DiscordPort,
    deps: BridgeDeps = {},
  ) {
    this.statePath = join(config.stateDir, "sessions.json");
    this.pollIntervalMs = deps.pollIntervalMs ?? 1000;
    this.endGraceMs = deps.endGraceMs ?? 1500;
    this.noticeIntervalMs = deps.noticeIntervalMs ?? 60_000;
    this.permIdleTimeoutMs = deps.permIdleTimeoutMs ?? 10_000;
    this.persistIntervalMs = deps.persistIntervalMs ?? 1000;
    this.backfillTurns = deps.backfillTurns ?? 3;
    this.statusOptions = { log: (m) => this.log(m), ...deps.status };
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? defaultLog;
    this.registry = Registry.fromJSON(this.loadSnapshot(), deps.registry);
    const pruned = this.registry.pruneHooks(deps.isAlive ?? pidAlive);
    if (pruned.length > 0) {
      this.log(`pruned ${pruned.length} persisted session(s) whose claude pid is gone`);
      this.persist();
    }
    this.queue = new SendQueue(
      async (threadId, payload) => {
        const sent = await port.send(threadId, payload);
        this.liveByThread(threadId)?.status.contentPosted(threadId);
        return sent;
      },
      {
        onDrop: (threadId, payload, error, attempts) => {
          if (error instanceof ThreadGoneError) this.onThreadGone(threadId, [payload]);
          else this.log(`dropped message for thread ${threadId} after ${attempts} attempts: ${String(error)}`);
        },
        ...deps.queue,
      },
    );
    this.socketHandlers = {
      onMessage: (connId, msg) => this.onMessage(connId, msg),
      onClose: (connId) => this.onClose(connId),
      onError: (connId, error) => this.log(`socket ${connId}: ${error}`),
    };
    port.onThreadMessage((e) => this.onThreadMessage(e));
    port.onThreadDelete((threadId) => this.onThreadGone(threadId, []));
    port.onButton((e) => {
      this.onButton(e).catch((err) => this.log(`button handling failed: ${String(err)}`));
    });
  }

  attachSocket(socket: Pick<SocketServer, "send">): void {
    this.socket = socket;
  }

  async stop(idleTimeoutMs = 5000): Promise<void> {
    this.stopped = true;
    for (const state of this.live.values()) {
      if (state.ending) clearTimeout(state.ending.timer);
      state.tailer?.stop();
      await state.status.stop();
    }
    this.live.clear();
    if (this.persistTimer !== undefined) this.persist();
    await Promise.race([this.queue.idle(), Bun.sleep(idleTimeoutMs)]);
    await this.queue.stop();
  }

  private loadSnapshot(): RegistrySnapshot {
    let raw: string;
    try {
      raw = readFileSync(this.statePath, "utf8");
    } catch {
      return { threads: {} };
    }
    try {
      return JSON.parse(raw) as RegistrySnapshot;
    } catch (err) {
      this.log(`ignoring unreadable ${this.statePath}: ${String(err)}`);
      return { threads: {} };
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer !== undefined) return;
    this.persistTimer = setTimeout(() => this.persist(), this.persistIntervalMs);
  }

  private persist(): void {
    clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
    try {
      mkdirSync(this.config.stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.registry.toJSON(), null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, this.statePath);
    } catch (err) {
      this.log(`failed to persist ${this.statePath}: ${String(err)}`);
    }
  }

  private send(connId: string, msg: Message): boolean {
    return this.socket?.send(connId, msg) ?? false;
  }

  private onMessage(connId: string, msg: Message): void {
    if (this.stopped) return;
    switch (msg.type) {
      case "hook_session_start":
        this.onJoin(
          this.registry.registerHook({
            sessionId: msg.session_id,
            transcriptPath: msg.transcript_path,
            cwd: msg.cwd,
            claudePid: msg.claude_pid,
          }),
        );
        this.persist();
        return;
      case "hook_session_end":
        this.registry.removeBySession(msg.session_id);
        this.persist();
        this.end(msg.session_id, "🔴 Session ended");
        return;
      case "channel_hello":
        this.onJoin(this.registry.channelHello(connId, msg.claude_pid));
        return;
      case "reply":
        this.onReply(connId, msg.text).catch((err) => this.log(`reply failed: ${String(err)}`));
        return;
      case "permission_request":
        this.onPermissionRequest(connId, msg).catch((err) => this.log(`permission request failed: ${String(err)}`));
        return;
      default:
        this.log(`ignoring unexpected ${msg.type} from ${connId}`);
    }
  }

  private onClose(connId: string): void {
    const session = this.registry.removeByConn(connId);
    if (session) this.end(session.sessionId, "🔌 Session disconnected");
  }

  private onJoin(event: JoinEvent | undefined): void {
    if (!event) return;
    if (event.previousSessionId !== undefined) this.end(event.previousSessionId, "🔴 Session ended");
    const { session } = event;
    const existing = this.live.get(session.sessionId);
    if (existing) {
      if (existing.ending) {
        clearTimeout(existing.ending.timer);
        existing.ending = undefined;
      }
      if (existing.threadId !== undefined) this.registry.setThread(session.sessionId, existing.threadId);
      return;
    }
    this.log(`session ${session.sessionId} joined (pid ${session.claudePid})`);
    const sibling = this.takeEndingSibling(session.claudePid);
    const state: LiveSession = {
      sessionId: session.sessionId,
      claudePid: session.claudePid,
      cwd: session.cwd,
      ready: Promise.resolve(undefined),
      caughtUp: false,
      buffer: [],
      status: undefined as unknown as StatusLine,
    };
    state.status = new StatusLine(
      this.port,
      () => (state.reopening ? undefined : state.threadId),
      (_thread, content) => this.emit(state, { content }),
      this.statusOptions,
    );
    this.live.set(session.sessionId, state);
    state.ready = this.attach(state, session.cwd, session.transcriptPath, event.restored === true, sibling).catch((err) => {
      this.log(`failed to attach session ${session.sessionId}: ${String(err)}`);
      return undefined;
    });
  }

  private async attach(
    state: LiveSession,
    cwd: string,
    transcriptPath: string,
    restored: boolean,
    sibling?: LiveSession,
  ): Promise<string | undefined> {
    const { sessionId } = state;
    let threadId = this.registry.getPersistedThread(sessionId);
    const reused = threadId !== undefined;
    if (threadId === undefined && sibling) await sibling.ready;
    const inherited = threadId === undefined ? sibling?.threadId : undefined;
    if (inherited !== undefined) {
      threadId = inherited;
      this.queue.enqueue(threadId, { content: `🔁 Switched to session \`${sessionId.slice(0, 8)}\`` });
    } else if (threadId === undefined) {
      const name = (basename(cwd) || cwd).replace(/`/g, "ˋ");
      const post = await this.port.createPost(threadTitle(cwd, new Date(this.now())), {
        content: neutralizeMentions(`🟢 Session started in \`${name}\``),
      });
      threadId = post.threadId;
    }
    state.threadId = threadId;
    this.registry.setThread(sessionId, threadId);
    this.persist();
    if (this.live.get(sessionId) !== state || this.stopped) return threadId;
    if (reused) this.queue.enqueue(threadId, { content: restored ? "🟢 Bridge reconnected" : "🟢 Session resumed" });
    let from: "end" | number = reused ? (this.registry.getOffset(sessionId) ?? "end") : 0;
    if (!reused) {
      const start = await backfillStart(transcriptPath, this.backfillTurns);
      from = start.offset;
      if (start.skipped) {
        this.queue.enqueue(threadId, {
          content: `⏪ Earlier history not shown; mirroring from the last ${this.backfillTurns} prompts.`,
        });
      }
      if (this.live.get(sessionId) !== state || this.stopped) return threadId;
    }
    const tailer = new Tailer(
      transcriptPath,
      (line) => {
        this.onLine(state, line);
        this.registry.setOffset(sessionId, tailer.lineEnd);
        this.schedulePersist();
      },
      {
        from,
        pollIntervalMs: this.pollIntervalMs,
        onError: (err) => this.log(`tailer for ${sessionId}: ${String(err)}`),
      },
    );
    state.tailer = tailer;
    await tailer.start();
    state.caughtUp = true;
    return threadId;
  }

  private onLine(state: LiveSession, line: string): void {
    const { sessionId } = state;
    let renderer = this.renderers.get(sessionId);
    if (!renderer) {
      renderer = new TranscriptRenderer({ home: homedir() });
      this.renderers.set(sessionId, renderer);
    }
    for (const event of parseLine(line)) {
      if (state.caughtUp) this.trackStatus(state, event);
      if (event.type === "user_prompt" && event.isChannel && this.registry.consumeEcho(sessionId, event.text)) continue;
      for (const payload of renderer.render(event)) this.emit(state, payload);
    }
  }

  private trackStatus(state: LiveSession, event: TranscriptEvent): void {
    switch (event.type) {
      case "turn_end":
        state.status.idle(event.durationMs, event.interrupted);
        return;
      case "tool_call":
        state.status.busy(event.name.replace(/^mcp__(.+?)__/, "$1 › "));
        return;
      default:
        state.status.busy(undefined);
    }
  }

  private liveByThread(threadId: string): LiveSession | undefined {
    for (const state of this.live.values()) if (state.threadId === threadId) return state;
    return undefined;
  }

  /** Posts to the session's thread, or holds the payload until a replacement post exists. */
  private emit(state: LiveSession, payload: Payload): void {
    if (state.threadId !== undefined && !state.reopening) {
      this.queue.enqueue(state.threadId, payload);
      return;
    }
    state.buffer.push(payload);
    if (!state.reopening && this.live.get(state.sessionId) === state) void this.reopen(state);
  }

  private reopen(state: LiveSession): Promise<string | undefined> {
    if (state.reopening) return state.reopening;
    const name = (basename(state.cwd) || state.cwd).replace(/`/g, "ˋ");
    state.reopening = this.port
      .createPost(threadTitle(state.cwd, new Date(this.now())), {
        content: neutralizeMentions(`🟢 Session continues in \`${name}\` (the previous post was deleted)`),
      })
      .then(({ threadId }) => {
        state.threadId = threadId;
        this.registry.setThread(state.sessionId, threadId);
        this.persist();
        this.log(`session ${state.sessionId}: reopened in thread ${threadId}`);
        return threadId;
      })
      .catch((err) => {
        this.log(`failed to reopen post for ${state.sessionId}: ${String(err)}`);
        return undefined;
      })
      .then((threadId) => {
        state.reopening = undefined;
        const held = state.buffer.splice(0);
        if (threadId !== undefined) for (const payload of held) this.queue.enqueue(threadId, payload);
        return threadId;
      });
    return state.reopening;
  }

  /**
   * A post was deleted in Discord. The local session is untouched; its next
   * output opens a fresh post, and anything still queued for the old one moves there.
   */
  private onThreadGone(threadId: string, dropped: Payload[]): void {
    const state = this.liveByThread(threadId);
    const held = [...dropped, ...this.queue.drain(threadId)];
    for (const [requestId, p] of this.pending) if (p.threadId === threadId) this.pending.delete(requestId);
    const forgotten = this.registry.forgetThread(threadId);
    if (forgotten.length > 0) this.persist();
    if (!state) {
      if (forgotten.length > 0) this.log(`post ${threadId} was deleted`);
      return;
    }
    this.log(`post ${threadId} for session ${state.sessionId} was deleted; a new one opens on its next output`);
    state.threadId = undefined;
    state.status.forget();
    state.buffer.unshift(...held);
    if (state.buffer.length > 0) void this.reopen(state);
  }

  private end(sessionId: string, note: string): void {
    const state = this.live.get(sessionId);
    if (!state || state.ending) return;
    this.log(`session ${sessionId}: ${note}`);
    state.ending = { note, timer: setTimeout(() => void this.finalize(state, note), this.endGraceMs) };
  }

  /**
   * `/resume` or `/clear` inside a running claude ends one session and starts
   * another in the same process; the new one keeps the old post instead of
   * opening a second one.
   */
  private takeEndingSibling(claudePid: number): LiveSession | undefined {
    for (const state of this.live.values()) {
      if (state.claudePid !== claudePid || !state.ending) continue;
      clearTimeout(state.ending.timer);
      void this.retire(state);
      return state;
    }
    return undefined;
  }

  private async retire(state: LiveSession): Promise<string | undefined> {
    if (this.live.get(state.sessionId) === state) this.live.delete(state.sessionId);
    state.tailer?.stop();
    await state.ready;
    state.tailer?.stop();
    await state.status.stop();
    const threadId = state.reopening ? await state.reopening : state.threadId;
    this.renderers.delete(state.sessionId);
    for (const [requestId, p] of this.pending) {
      if (p.sessionId !== state.sessionId) continue;
      this.pending.delete(requestId);
      await this.resolveButtons(p, "⌛ Expired");
    }
    return threadId;
  }

  private async finalize(state: LiveSession, note: string): Promise<void> {
    const threadId = await this.retire(state);
    if (threadId !== undefined) this.queue.enqueue(threadId, { content: note });
  }

  private async threadFor(connId: string): Promise<{ sessionId: string; threadId: string } | undefined> {
    const session = this.registry.getByConn(connId);
    if (!session) {
      this.log(`message from ${connId} with no joined session; dropped`);
      return undefined;
    }
    const state = this.live.get(session.sessionId);
    if (!state) return undefined;
    await state.ready;
    if (state.reopening) await state.reopening;
    const threadId = state.threadId ?? (await this.reopen(state));
    return threadId === undefined ? undefined : { sessionId: session.sessionId, threadId };
  }

  private async onReply(connId: string, text: string): Promise<void> {
    const target = await this.threadFor(connId);
    if (!target) return;
    for (const content of chunkText(neutralizeMentions(`**🤖 Claude → you**\n${text}`))) {
      this.queue.enqueue(target.threadId, { content });
    }
  }

  private async onPermissionRequest(connId: string, req: PermissionRequest): Promise<void> {
    const target = await this.threadFor(connId);
    if (!target) return;
    await Promise.race([this.queue.idle(), Bun.sleep(this.permIdleTimeoutMs)]);
    const { messageId } = await this.port.send(target.threadId, {
      content: permissionContent(req),
      buttons: [
        { customId: permCustomId(req.request_id, "allow"), label: "Allow", style: "success" },
        { customId: permCustomId(req.request_id, "deny"), label: "Deny", style: "danger" },
      ],
    });
    const pending: PendingPermission = { ...target, messageId };
    const state = this.live.get(target.sessionId);
    state?.status.setDetail("waiting for your approval");
    if (!state || state.ending || this.registry.getBySession(target.sessionId) === undefined) {
      await this.resolveButtons(pending, "⌛ Expired");
      return;
    }
    this.pending.set(req.request_id, pending);
  }

  private async resolveButtons(p: PendingPermission, label: string): Promise<void> {
    try {
      await this.port.editButtonsResolved(p.threadId, p.messageId, label);
    } catch (err) {
      this.log(`failed to resolve buttons on ${p.messageId}: ${String(err)}`);
    }
  }

  private async onButton(e: ButtonEvent): Promise<void> {
    const parsed = parsePermCustomId(e.customId);
    if (!parsed) return;
    if (!isAllowed(this.config, e.userId)) {
      this.log(`ignoring button click from non-allowlisted user ${e.userId}`);
      await e.ack("You're not allowed to answer this.", true);
      return;
    }
    const p = this.pending.get(parsed.requestId);
    if (!p) {
      await e.ack("This request was already answered.", true);
      return;
    }
    this.pending.delete(parsed.requestId);
    const session = this.registry.getBySession(p.sessionId);
    const delivered =
      session !== undefined &&
      this.send(session.channelConnId, {
        type: "permission_verdict",
        request_id: parsed.requestId,
        behavior: parsed.behavior,
      });
    if (!delivered) {
      await e.ack("This session isn't connected anymore.", true);
      await this.resolveButtons(p, "⌛ Expired");
      return;
    }
    await e.ack();
    this.live.get(p.sessionId)?.status.setDetail(undefined);
    const who = neutralizeMentions(e.userName);
    await this.resolveButtons(p, parsed.behavior === "allow" ? `✅ Allowed by ${who}` : `❌ Denied by ${who}`);
  }

  private onThreadMessage(e: ThreadMessageEvent): void {
    if (this.stopped) return;
    if (!isAllowed(this.config, e.userId)) {
      this.log(`ignoring message from non-allowlisted user ${e.userId} in thread ${e.threadId}`);
      return;
    }
    const session = this.registry.getByThread(e.threadId);
    if (session) {
      this.registry.markInjected(session.sessionId, e.text);
      const delivered = this.send(session.channelConnId, {
        type: "inbound",
        content: e.text,
        meta: sanitizeMeta({ user_id: e.userId, user_name: e.userName, thread_id: e.threadId }),
      });
      if (delivered) {
        this.live.get(session.sessionId)?.status.busy(undefined);
        return;
      }
    }
    const last = this.noticeAt.get(e.threadId);
    const now = this.now();
    if (last !== undefined && now - last < this.noticeIntervalMs) return;
    this.noticeAt.set(e.threadId, now);
    this.queue.enqueue(e.threadId, { content: NOT_CONNECTED_NOTICE });
  }
}
