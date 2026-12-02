import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLine, type TranscriptEvent } from "../core/transcript.ts";
import { Tailer } from "./tailer.ts";

/**
 * Claude Code writes each subagent's transcript to
 * `<project>/<session-id>/subagents/agent-<id>.jsonl`, next to a
 * `agent-<id>.meta.json` holding its description and a `finished` flag.
 */
export function subagentDir(transcriptPath: string, sessionId: string): string {
  return join(transcriptPath.replace(/\/[^/]*$/, ""), sessionId, "subagents");
}

export interface Subagent {
  agentId: string;
  description: string;
  agentType: string;
  firstAt?: number;
  lastAt?: number;
  /** The SubagentHandback report, else the last text the agent wrote. */
  report?: string;
}

export interface SubagentHandlers {
  onEvent(agent: Subagent, event: TranscriptEvent): void;
  onFinish(agent: Subagent): void;
  onCountChange(running: number): void;
}

export interface SubagentWatcherOptions {
  pollIntervalMs?: number;
  log?: (msg: string) => void;
}

interface Tracked {
  agent: Subagent;
  tailer: Tailer;
  lastText?: string;
  finishing?: boolean;
}

const FILE_RE = /^agent-([A-Za-z0-9_-]+)\.jsonl$/;
const HANDBACK = "SubagentHandback";

interface Meta {
  description?: unknown;
  agentType?: unknown;
  finished?: unknown;
}

function readMeta(dir: string, agentId: string): Meta | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, `agent-${agentId}.meta.json`), "utf8")) as Meta;
  } catch {
    return undefined;
  }
}

function timestampOf(line: string): number | undefined {
  const m = /"timestamp":"([^"]+)"/.exec(line);
  const t = m?.[1] ? Date.parse(m[1]) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

export class SubagentWatcher {
  private readonly tracked = new Map<string, Tracked>();
  private readonly seen = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;
  private stopped = false;
  private readonly pollIntervalMs: number;
  private readonly log: (msg: string) => void;

  constructor(
    private readonly dir: string,
    private readonly handlers: SubagentHandlers,
    opts: SubagentWatcherOptions = {},
  ) {
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000;
    this.log = opts.log ?? (() => {});
  }

  get running(): number {
    return this.tracked.size;
  }

  /** Agents already on disk are history: finished ones are ignored, running ones are followed from now on. */
  async start(): Promise<void> {
    for (const agentId of this.list()) {
      this.seen.add(agentId);
      const meta = readMeta(this.dir, agentId);
      if (meta?.finished === true) continue;
      await this.track(agentId, meta, "end");
    }
    if (this.tracked.size > 0) this.handlers.onCountChange(this.tracked.size);
    this.timer = setInterval(() => void this.poll(), this.pollIntervalMs);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    for (const t of this.tracked.values()) t.tailer.stop();
    this.tracked.clear();
  }

  async poll(): Promise<void> {
    if (this.polling || this.stopped) return;
    this.polling = true;
    try {
      let changed = false;
      for (const agentId of this.list()) {
        if (this.seen.has(agentId)) continue;
        this.seen.add(agentId);
        await this.track(agentId, readMeta(this.dir, agentId), "start");
        changed = true;
      }
      for (const [agentId, t] of this.tracked) {
        if (t.finishing || readMeta(this.dir, agentId)?.finished !== true) continue;
        t.finishing = true;
        await t.tailer.poll();
        t.tailer.stop();
        this.tracked.delete(agentId);
        t.agent.report ??= t.lastText;
        this.handlers.onFinish(t.agent);
        changed = true;
      }
      if (changed && !this.stopped) this.handlers.onCountChange(this.tracked.size);
    } catch (err) {
      this.log(`subagent poll failed: ${String(err)}`);
    } finally {
      this.polling = false;
    }
  }

  private list(): string[] {
    try {
      return readdirSync(this.dir).flatMap((f) => {
        const m = FILE_RE.exec(f);
        return m?.[1] ? [m[1]] : [];
      });
    } catch {
      return [];
    }
  }

  private async track(agentId: string, meta: Meta | undefined, from: "start" | "end"): Promise<void> {
    const agent: Subagent = {
      agentId,
      description: typeof meta?.description === "string" ? meta.description : "subagent",
      agentType: typeof meta?.agentType === "string" ? meta.agentType.replace(/^[^:]+:/, "") : "agent",
    };
    const t: Tracked = { agent, tailer: undefined as unknown as Tailer };
    t.tailer = new Tailer(
      join(this.dir, `agent-${agentId}.jsonl`),
      (line) => {
        const at = timestampOf(line);
        if (at !== undefined) {
          agent.firstAt ??= at;
          agent.lastAt = at;
        }
        for (const event of parseLine(line, { sidechain: true })) {
          if (event.type === "assistant_text") t.lastText = event.text;
          if (event.type === "tool_call" && event.name === HANDBACK) {
            const message = (event.input as { message?: unknown } | null)?.message;
            if (typeof message === "string" && message.trim()) agent.report = message;
          }
          this.handlers.onEvent(agent, event);
        }
      },
      { from, pollIntervalMs: this.pollIntervalMs, onError: (err) => this.log(`subagent ${agentId}: ${String(err)}`) },
    );
    this.tracked.set(agentId, t);
    await t.tailer.start();
  }
}
