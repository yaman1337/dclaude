import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Registry, type JoinEvent, type RegistryOptions, type RegistrySnapshot } from "../core/registry.ts";
import { chunkText, neutralizeMentions, renderSubagentFinish, threadTitle, TranscriptRenderer } from "../core/render.ts";
import { parseLine, type TranscriptEvent } from "../core/transcript.ts";
import { isAllowed, type Config } from "../shared/config.ts";
import { sanitizeMeta, type AskQuestion, type AskRequest, type Message, type PermissionRequest } from "../shared/protocol.ts";
import { parsePermCustomId, permCustomId, ThreadGoneError, type AutocompleteEvent, type ButtonEvent, type CommandEvent, type DiscordPort, type ThreadMessageEvent } from "./port.ts";
import { SendQueue, type Payload, type SendQueueOptions } from "./sendQueue.ts";
import { formatDuration, StatusLine, type StatusOptions } from "./status.ts";
import { subagentDir, SubagentWatcher, type Subagent } from "./subagents.ts";
import { SkillIndex } from "./skills.ts";
import { formatUsage, latestSnapshot, readSnapshot } from "./usage.ts";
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
  transcriptPath: string;
  skills?: SkillIndex;
  /** Settles once the first post exists and the tailer has caught up. */
  ready: Promise<string | undefined>;
  threadId?: string;
  tailer?: Tailer;
  subagents?: SubagentWatcher;
  ending?: { note: string; timer: ReturnType<typeof setTimeout> };
  status: StatusLine;
  /** Lines replayed on attach are history; only later lines drive the status line. */
  caughtUp: boolean;
  /** Set while a replacement post for a deleted one is being created. */
  reopening?: Promise<string | undefined>;
  /** Payloads waiting for a replacement post. */
  buffer: Payload[];
  /** Whether the latest prompt came from Discord; questions are asked where the user is. */
  lastPromptFromDiscord: boolean;
}

interface PendingAsk {
  requestId: string;
  connId: string;
  sessionId: string;
  threadId: string;
  questions: AskQuestion[];
  answers: (string | undefined)[];
  messageIds: (string | undefined)[];
}

const ASK_PREFIX = "ask:";
const ASK_BUTTON_MAX = 4;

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
  private readonly asks = new Map<string, PendingAsk>();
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
    port.onCommand((e) => {
      this.onCommand(e).catch((err) => this.log(`command /${e.name} failed: ${String(err)}`));
    });
    port.onAutocomplete((e) => {
      this.onAutocomplete(e).catch((err) => this.log(`autocomplete failed: ${String(err)}`));
    });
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
      state.subagents?.stop();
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
      case "ask_request":
        this.onAsk(connId, msg).catch((err) => {
          this.log(`ask failed: ${String(err)}`);
          this.send(connId, { type: "ask_answer", request_id: msg.request_id });
        });
        return;
      case "permission_request":
        this.onPermissionRequest(connId, msg).catch((err) => this.log(`permission request failed: ${String(err)}`));
        return;
      default:
        this.log(`ignoring unexpected ${msg.type} from ${connId}`);
    }
  }

  private onClose(connId: string): void {
    for (const ask of this.asks.values()) {
      if (ask.connId === connId) void this.closeAsk(ask, undefined, "⌛ Answered in the terminal");
    }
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
      transcriptPath: session.transcriptPath,
      ready: Promise.resolve(undefined),
      caughtUp: false,
      buffer: [],
      lastPromptFromDiscord: false,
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
    if (this.live.get(sessionId) !== state || this.stopped) return threadId;
    const watcher = new SubagentWatcher(
      subagentDir(transcriptPath, sessionId),
      {
        onEvent: (agent, event) => {
          state.status.touch();
          if (event.type !== "tool_call") return;
          const line = this.rendererFor(sessionId).toolLine(event.name, event.input);
          if (line) this.emit(state, { content: `-# ↳ 🤖 *${this.agentLabel(agent)}* · ${line}` });
        },
        onFinish: (agent) => {
          const duration =
            agent.firstAt !== undefined && agent.lastAt !== undefined ? formatDuration(agent.lastAt - agent.firstAt) : undefined;
          for (const payload of renderSubagentFinish(agent.agentType, this.agentLabel(agent), duration, agent.report)) {
            this.emit(state, payload);
          }
        },
        onCountChange: (running) => state.status.setAgents(running),
      },
      { pollIntervalMs: this.pollIntervalMs, log: (m) => this.log(m) },
    );
    state.subagents = watcher;
    await watcher.start();
    return threadId;
  }

  private rendererFor(sessionId: string): TranscriptRenderer {
    let renderer = this.renderers.get(sessionId);
    if (!renderer) {
      renderer = new TranscriptRenderer({ home: homedir() });
      this.renderers.set(sessionId, renderer);
    }
    return renderer;
  }

  private agentLabel(agent: Subagent): string {
    return neutralizeMentions(agent.description.replace(/[*_`~|]/g, "").replace(/\s+/g, " ").slice(0, 80));
  }

  private onLine(state: LiveSession, line: string): void {
    const { sessionId } = state;
    const renderer = this.rendererFor(sessionId);
    for (const event of parseLine(line)) {
      if (state.caughtUp) this.trackStatus(state, event);
      if (event.type === "user_prompt") state.lastPromptFromDiscord = event.isChannel;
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
    for (const ask of this.asks.values()) {
      if (ask.threadId !== threadId) continue;
      this.asks.delete(ask.requestId);
      this.send(ask.connId, { type: "ask_answer", request_id: ask.requestId });
    }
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
    state.subagents?.stop();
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

  private async resolveButtons(p: { threadId: string; messageId: string }, label: string): Promise<void> {
    try {
      await this.port.editButtonsResolved(p.threadId, p.messageId, label);
    } catch (err) {
      this.log(`failed to resolve buttons on ${p.messageId}: ${String(err)}`);
    }
  }

  /**
   * AskUserQuestion, via its PreToolUse hook. The question is asked in Discord
   * only when the user's latest prompt came from there; otherwise the hook is
   * told to fall back to the terminal dialog straight away.
   */
  private async onAsk(connId: string, msg: AskRequest): Promise<void> {
    const skip = () => void this.send(connId, { type: "ask_answer", request_id: msg.request_id });
    const state = this.live.get(msg.session_id);
    if (!state || !state.lastPromptFromDiscord) return skip();
    await state.ready;
    if (state.reopening) await state.reopening;
    const threadId = state.threadId ?? (await this.reopen(state));
    if (threadId === undefined) return skip();
    await Promise.race([this.queue.idle(), Bun.sleep(this.permIdleTimeoutMs)]);
    const ask: PendingAsk = {
      requestId: msg.request_id,
      connId,
      sessionId: msg.session_id,
      threadId,
      questions: msg.questions,
      answers: msg.questions.map(() => undefined),
      messageIds: msg.questions.map(() => undefined),
    };
    this.asks.set(ask.requestId, ask);
    state.status.setDetail("waiting for your answer");
    for (const [i, q] of msg.questions.entries()) {
      const last = i === msg.questions.length - 1;
      const lines = [`🗳️ **${q.header ? `${q.header}: ` : ""}${q.question}**`];
      if (i === 0) lines.push("-# Pick an option, or type your own answer in this thread.");
      const terminal = { customId: `${ASK_PREFIX}${ask.requestId}:term`, label: "Answer in terminal", style: "secondary" as const };
      const useButtons = !q.multiSelect && q.options.length <= ASK_BUTTON_MAX;
      const buttons = useButtons
        ? q.options.map((o, j) => ({ customId: `${ASK_PREFIX}${ask.requestId}:${i}:${j}`, label: o.label, style: "secondary" as const }))
        : [];
      if (last) buttons.push(terminal);
      const { messageId } = await this.port.send(threadId, {
        content: neutralizeMentions(lines.join("\n")),
        ...(useButtons
          ? {}
          : {
              select: {
                customId: `${ASK_PREFIX}${ask.requestId}:${i}:sel`,
                placeholder: q.multiSelect ? "Pick one or more" : "Pick one",
                options: q.options.map((o, j) => ({
                  label: o.label,
                  value: String(j),
                  ...(o.description ? { description: o.description } : {}),
                })),
                minValues: 1,
                maxValues: q.multiSelect ? q.options.length : 1,
              },
            }),
        ...(buttons.length > 0 ? { buttons } : {}),
      });
      ask.messageIds[i] = messageId;
      if (!this.asks.has(ask.requestId)) {
        await this.resolveButtons({ threadId, messageId }, "⌛ Answered in the terminal");
        return;
      }
    }
  }

  private async onAskClick(e: ButtonEvent): Promise<void> {
    const [, requestId = "", a = "", b] = e.customId.split(":");
    const ask = this.asks.get(requestId);
    if (!ask) {
      await e.ack("This question was already answered.", true);
      return;
    }
    const who = neutralizeMentions(e.userName);
    if (a === "term") {
      await e.ack();
      await this.closeAsk(ask, undefined, `🖥 Moved to the terminal by ${who}`);
      return;
    }
    const index = Number(a);
    const q = ask.questions[index];
    if (!q || ask.answers[index] !== undefined) {
      await e.ack("This question was already answered.", true);
      return;
    }
    const picks = b === "sel" ? (e.values ?? []).map(Number) : [Number(b)];
    const labels = picks.flatMap((j) => (q.options[j] ? [q.options[j].label] : []));
    if (labels.length === 0) {
      await e.ack("That option isn't available.", true);
      return;
    }
    await e.ack();
    await this.answerAsk(ask, index, labels.join(", "), who);
  }

  private async answerAsk(ask: PendingAsk, index: number, answer: string, who: string): Promise<void> {
    ask.answers[index] = answer;
    const messageId = ask.messageIds[index];
    if (messageId !== undefined) {
      await this.resolveButtons({ threadId: ask.threadId, messageId }, neutralizeMentions(`✅ ${answer} — ${who}`));
    }
    if (ask.answers.every((x) => x !== undefined)) {
      const answers: Record<string, string> = {};
      ask.questions.forEach((q, i) => (answers[q.question] = ask.answers[i] ?? ""));
      await this.closeAsk(ask, answers);
    }
  }

  /** Hands the answers (or a terminal fallback) to the hook and resolves any unanswered question messages. */
  private async closeAsk(ask: PendingAsk, answers: Record<string, string> | undefined, label?: string): Promise<void> {
    if (!this.asks.delete(ask.requestId)) return;
    this.send(ask.connId, { type: "ask_answer", request_id: ask.requestId, ...(answers ? { answers } : {}) });
    this.live.get(ask.sessionId)?.status.setDetail(undefined);
    if (label === undefined) return;
    for (const [i, messageId] of ask.messageIds.entries()) {
      if (messageId === undefined || ask.answers[i] !== undefined) continue;
      await this.resolveButtons({ threadId: ask.threadId, messageId }, label);
    }
  }

  private async onButton(e: ButtonEvent): Promise<void> {
    const isAsk = e.customId.startsWith(ASK_PREFIX);
    const parsed = parsePermCustomId(e.customId);
    if (!parsed && !isAsk) return;
    if (!isAllowed(this.config, e.userId)) {
      this.log(`ignoring button click from non-allowlisted user ${e.userId}`);
      await e.ack("You're not allowed to answer this.", true);
      return;
    }
    if (!parsed) {
      await this.onAskClick(e);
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

  private skillIndex(state: LiveSession): SkillIndex {
    state.skills ??= new SkillIndex(state.transcriptPath);
    return state.skills;
  }

  private async onAutocomplete(e: AutocompleteEvent): Promise<void> {
    if (e.commandName !== "skill" || !isAllowed(this.config, e.userId)) {
      await e.respond([]);
      return;
    }
    const state = this.liveByThread(e.threadId);
    if (!state) {
      await e.respond([]);
      return;
    }
    const query = e.focused.trim().toLowerCase().replace(/^\//, "");
    const skills = await this.skillIndex(state).list();
    const ranked = skills
      .filter((s) => query === "" || s.name.toLowerCase().includes(query))
      .sort((a, b) => Number(!a.name.toLowerCase().startsWith(query)) - Number(!b.name.toLowerCase().startsWith(query)));
    await e.respond(
      ranked.slice(0, 25).map((s) => {
        const label = s.description ? `/${s.name} — ${s.description}` : `/${s.name}`;
        return { name: label.length > 100 ? `${label.slice(0, 99)}…` : label, value: s.name.slice(0, 100) };
      }),
    );
  }

  private describeSession(state: LiveSession): string {
    const where = (basename(state.cwd) || state.cwd).replace(/`/g, "ˋ");
    const elapsed = state.status.elapsedMs;
    const agents = state.status.runningAgents;
    const doing = elapsed === undefined ? "💤 idle" : `⚙️ working for ${formatDuration(elapsed)}`;
    return `\`${where}\` · ${doing}${agents > 0 ? ` · ${agents} agent${agents === 1 ? "" : "s"} running` : ""}`;
  }

  private async onCommand(e: CommandEvent): Promise<void> {
    if (!isAllowed(this.config, e.userId)) {
      await e.reply("You're not allowed to use this bot.", true);
      return;
    }
    if (e.name === "sessions") {
      const lines = [...this.live.values()]
        .filter((s) => s.threadId !== undefined && !s.ending)
        .map((s) => `• <#${s.threadId}> — ${this.describeSession(s)}`);
      await e.reply(lines.length > 0 ? lines.join("\n") : "No live sessions.", true);
      return;
    }
    if (e.name === "usage") {
      const here = this.liveByThread(e.threadId);
      const session = here ? readSnapshot(this.config.stateDir, here.sessionId) : undefined;
      await e.reply(formatUsage(latestSnapshot(this.config.stateDir), session, this.now()), true);
      return;
    }
    const state = this.liveByThread(e.threadId);
    if (!state) {
      await e.reply("There's no live session in this channel. Use it inside a session's post.", true);
      return;
    }
    if (e.name === "status") {
      const from = state.lastPromptFromDiscord ? "Discord" : "the terminal";
      await e.reply(
        neutralizeMentions(
          `${this.describeSession(state)}\nSession \`${state.sessionId.slice(0, 8)}\` · last prompt from ${from}`,
        ),
        true,
      );
      return;
    }
    if (e.name === "skill") {
      const name = (e.options.name ?? "").trim().replace(/^\//, "");
      const args = (e.options.args ?? "").trim();
      if (!name) {
        await e.reply("Pick a skill.", true);
        return;
      }
      const session = this.registry.getByThread(e.threadId);
      const content = `Run the /${name} skill${args ? ` with these arguments: ${args}` : ""}.`;
      if (session) this.registry.markInjected(session.sessionId, content);
      const delivered =
        session !== undefined &&
        this.send(session.channelConnId, {
          type: "inbound",
          content,
          meta: sanitizeMeta({ user_id: e.userId, user_name: e.userName, thread_id: e.threadId }),
        });
      if (!delivered) {
        await e.reply(NOT_CONNECTED_NOTICE, true);
        return;
      }
      state.status.busy(undefined);
      await e.reply(neutralizeMentions(`▶️ **/${name}**${args ? ` ${args}` : ""}`));
      return;
    }
    await e.reply(`Unknown command /${e.name}.`, true);
  }

  private onThreadMessage(e: ThreadMessageEvent): void {
    if (this.stopped) return;
    if (!isAllowed(this.config, e.userId)) {
      this.log(`ignoring message from non-allowlisted user ${e.userId} in thread ${e.threadId}`);
      return;
    }
    const ask = [...this.asks.values()].find((a) => a.threadId === e.threadId);
    if (ask) {
      const index = ask.answers.findIndex((a) => a === undefined);
      if (index !== -1) {
        void this.answerAsk(ask, index, e.text, neutralizeMentions(e.userName));
        return;
      }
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
