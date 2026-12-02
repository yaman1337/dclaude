import type { DiscordPort } from "./port.ts";

const VERBS = [
  "Thinking",
  "Pondering",
  "Brewing",
  "Cogitating",
  "Mulling",
  "Noodling",
  "Percolating",
  "Simmering",
  "Tinkering",
  "Crunching",
  "Musing",
  "Conjuring",
];

const PAST: Record<string, string> = {
  Thinking: "Thought",
  Pondering: "Pondered",
  Brewing: "Brewed",
  Cogitating: "Cogitated",
  Mulling: "Mulled",
  Noodling: "Noodled",
  Percolating: "Percolated",
  Simmering: "Simmered",
  Tinkering: "Tinkered",
  Crunching: "Crunched",
  Musing: "Mused",
  Conjuring: "Conjured",
};

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export interface StatusOptions {
  /** How often the status message is refreshed and the typing indicator renewed. */
  tickMs?: number;
  /** Turns at least this long get a "✻ Brewed for 1m 3s" footer. */
  footerAfterMs?: number;
  /** A busy status with no transcript activity for this long is assumed stale and cleared. */
  staleAfterMs?: number;
  now?: () => number;
  random?: () => number;
  log?: (msg: string) => void;
}

export type StatusPort = Pick<DiscordPort, "send" | "editMessage" | "deleteMessage" | "sendTyping">;

/**
 * The "✻ Pondering… (12s · Bash)" line Claude Code shows while a turn runs,
 * kept as the last message of the thread plus Discord's typing indicator.
 */
export class StatusLine {
  private startedAt: number | undefined;
  private lastActivity = 0;
  private verb = "Thinking";
  private detail: string | undefined;
  private messageId: string | undefined;
  private messageThread: string | undefined;
  private buried = false;
  private agents = 0;
  /** The main turn ended while subagents were still running. */
  private idlePending = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private readonly tickMs: number;
  private readonly footerAfterMs: number;
  private readonly staleAfterMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: (msg: string) => void;

  constructor(
    private readonly port: StatusPort,
    private readonly threadId: () => string | undefined,
    private readonly footer: (threadId: string, content: string) => void,
    opts: StatusOptions = {},
  ) {
    this.tickMs = opts.tickMs ?? 8000;
    this.footerAfterMs = opts.footerAfterMs ?? 30_000;
    this.staleAfterMs = opts.staleAfterMs ?? 15 * 60_000;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.log = opts.log ?? (() => {});
  }

  get runningAgents(): number {
    return this.agents;
  }

  /** How long the current turn has run, or undefined when idle. */
  get elapsedMs(): number | undefined {
    return this.startedAt === undefined ? undefined : this.now() - this.startedAt;
  }

  get active(): boolean {
    return this.startedAt !== undefined;
  }

  /** A turn is running: a prompt arrived or Claude produced output. */
  busy(detail?: string): void {
    this.lastActivity = this.now();
    this.idlePending = false;
    if (detail !== undefined) this.detail = detail;
    if (this.startedAt !== undefined) return;
    this.startedAt = this.now();
    this.verb = VERBS[Math.floor(this.random() * VERBS.length)] ?? "Thinking";
    this.timer = setInterval(() => this.enqueue(() => this.tick()), this.tickMs);
    this.enqueue(() => this.tick());
  }

  setDetail(detail: string | undefined): void {
    this.detail = detail;
    if (this.active) this.enqueue(() => this.tick());
  }

  /** Something was posted after the status message, so it is no longer the last one. */
  contentPosted(threadId: string): void {
    if (this.messageId !== undefined && threadId === this.messageThread) this.buried = true;
  }

  /** Something happened (e.g. a subagent wrote a line); keeps the stale timer from firing. */
  touch(): void {
    this.lastActivity = this.now();
  }

  /** Number of running subagents; the line keeps going until they finish too. */
  setAgents(count: number): void {
    const was = this.agents;
    this.agents = count;
    if (count > 0 && !this.active) {
      this.busy(undefined);
      this.idlePending = true;
      return;
    }
    if (count === 0 && this.idlePending) {
      this.idlePending = false;
      this.idle();
      return;
    }
    if (count !== was && this.active) this.enqueue(() => this.tick());
  }

  /** The turn ended. `durationMs` comes from the transcript when it is known. */
  idle(durationMs?: number, interrupted = false): void {
    if (this.startedAt === undefined) return;
    if (this.agents > 0 && !interrupted) {
      this.idlePending = true;
      this.detail = undefined;
      return;
    }
    const elapsed = durationMs ?? this.now() - this.startedAt;
    const verb = this.verb;
    this.startedAt = undefined;
    this.detail = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
    this.enqueue(async () => {
      await this.clear();
      const thread = this.threadId();
      if (thread === undefined) return;
      if (interrupted) this.footer(thread, "-# ✻ Interrupted");
      else if (elapsed >= this.footerAfterMs) this.footer(thread, `-# ✻ ${PAST[verb] ?? "Worked"} for ${formatDuration(elapsed)}`);
    });
  }

  /** Stop without a footer, e.g. when the session ends. */
  stop(): Promise<void> {
    this.startedAt = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
    this.enqueue(() => this.clear());
    return this.chain;
  }

  /** The thread was deleted; forget the message without touching Discord. */
  forget(): void {
    this.messageId = undefined;
    this.messageThread = undefined;
    this.buried = false;
  }

  private enqueue(fn: () => Promise<void>): void {
    this.chain = this.chain.then(fn).catch((err) => this.log(`status update failed: ${String(err)}`));
  }

  private text(): string {
    const elapsed = formatDuration(this.now() - (this.startedAt ?? this.now()));
    const parts = [elapsed, ...(this.detail ? [this.detail] : [])];
    if (this.agents > 0) parts.push(`${this.agents} agent${this.agents === 1 ? "" : "s"} running`);
    return `-# ✻ ${this.verb}… (${parts.join(" · ")})`;
  }

  private async tick(): Promise<void> {
    if (this.startedAt === undefined) return;
    if (this.now() - this.lastActivity >= this.staleAfterMs) {
      this.log("status: no activity, clearing");
      this.agents = 0;
      this.idle(undefined, false);
      return;
    }
    const thread = this.threadId();
    if (thread === undefined) return;
    if (this.messageThread !== undefined && this.messageThread !== thread) this.forget();
    void this.port.sendTyping(thread).catch(() => {});
    const content = this.text();
    if (this.messageId !== undefined && !this.buried) {
      await this.port.editMessage(thread, this.messageId, content);
      return;
    }
    await this.clear();
    const { messageId } = await this.port.send(thread, { content });
    this.messageId = messageId;
    this.messageThread = thread;
    this.buried = false;
  }

  private async clear(): Promise<void> {
    const id = this.messageId;
    const thread = this.messageThread;
    this.forget();
    if (id === undefined || thread === undefined) return;
    try {
      await this.port.deleteMessage(thread, id);
    } catch (err) {
      this.log(`status: delete failed: ${String(err)}`);
    }
  }
}
