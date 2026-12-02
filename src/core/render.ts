import { basename } from "node:path";
import { MAX_CONTENT_LENGTH, type Payload } from "../daemon/sendQueue.ts";
import type { TranscriptEvent } from "./transcript.ts";

export interface RenderOptions {
  toolResultLimit?: number;
  /** Home directory, shown as ~ in tool paths. */
  home?: string;
}

const DEFAULT_TOOL_RESULT_LIMIT = 1500;
const BASH_COMMAND_LIMIT = 1000;
const INLINE_LIMIT = 300;
const THREAD_TITLE_LIMIT = 100;
const FENCE_RE = /^\s*```+\s*([\w+#.-]*)/;
const FENCE_CLOSE = "\n```";
const ZWSP = "​";

export function neutralizeMentions(text: string): string {
  return text.replace(/@(everyone|here)/g, `@${ZWSP}$1`).replace(/<@([!&]?\d+)>/g, `<@${ZWSP}$1>`);
}

function sliceSafe(text: string, end: number): number {
  const code = text.charCodeAt(end - 1);
  return end > 1 && code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, sliceSafe(text, max - 1))}…`;
}

export function chunkText(text: string, limit = MAX_CONTENT_LENGTH): string[] {
  const chunks: string[] = [];
  let cur = "";
  let bodyStart = 0;
  let fence: string | null = null;

  const flush = () => {
    chunks.push(fence ? cur + FENCE_CLOSE : cur);
    cur = fence ?? "";
    bodyStart = cur.length;
  };

  for (const line of text.split("\n")) {
    let rest = line;
    for (;;) {
      const sep = cur === "" ? "" : "\n";
      const match = FENCE_RE.exec(rest);
      const nextFence: string | null = match ? (fence ? null : `\`\`\`${(match[1] ?? "").slice(0, 20)}`) : fence;
      const needed = cur.length + sep.length + rest.length + (nextFence ? FENCE_CLOSE.length : 0);
      if (needed <= limit) {
        cur += sep + rest;
        fence = nextFence;
        break;
      }
      if (cur.length > bodyStart) {
        flush();
        continue;
      }
      const room = limit - cur.length - sep.length - (fence ? FENCE_CLOSE.length : 0);
      const cut = sliceSafe(rest, Math.max(1, room));
      cur += sep + rest.slice(0, cut);
      rest = rest.slice(cut);
      flush();
    }
  }
  if (cur.length > bodyStart) chunks.push(fence ? cur + FENCE_CLOSE : cur);
  return chunks;
}

function inlineCode(text: string): string {
  return `\`${text.replace(/`/g, "ˋ").replace(/\n/g, " ")}\``;
}

function codeBlock(text: string, lang = ""): string {
  return `\`\`\`${lang}\n${text.replace(/```/g, `\`${ZWSP}\`\``)}\n\`\`\``;
}

function field(input: unknown, key: string): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TABLE_RULE_RE = /^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{0,}:?\s*\|?\s*$/;

function tableCells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim().replace(/\*\*|`/g, ""));
}

const TABLE_CODE_WIDTH = 60;

function layoutTable(rows: string[]): string {
  const cells = rows.filter((r) => !TABLE_RULE_RE.test(r)).map(tableCells);
  const widths: number[] = [];
  for (const row of cells) row.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  const total = widths.reduce((a, w) => a + w + 2, 0);
  if (total > TABLE_CODE_WIDTH) {
    const [header, ...body] = cells;
    const names = header ?? [];
    return body
      .map((row) => {
        const [first, ...rest] = row;
        const details = rest.map((c, i) => (names[i + 1] ? `${names[i + 1]}: ${c}` : c)).filter((d) => !d.endsWith(": "));
        return `• **${first ?? ""}**${details.length ? ` — ${details.join(" · ")}` : ""}`;
      })
      .join("\n");
  }
  const lines = cells.map((row) => row.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd());
  if (lines.length > 1) lines.splice(1, 0, widths.map((w) => "─".repeat(w)).join("  "));
  return codeBlock(lines.join("\n"));
}

/** Discord has no Markdown tables; show them as aligned text in a code block. */
export function formatTables(text: string): string {
  const out: string[] = [];
  const lines = text.split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) inFence = !inFence;
    const next = lines[i + 1];
    if (!inFence && TABLE_ROW_RE.test(line) && next !== undefined && TABLE_RULE_RE.test(next)) {
      const rows = [line];
      while (i + 1 < lines.length && TABLE_ROW_RE.test(lines[i + 1]!)) rows.push(lines[++i]!);
      out.push(layoutTable(rows));
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Tools whose calls and results are bookkeeping, not conversation. */
const HIDDEN_TOOL_RE = /^(?:ToolSearch|SubagentHandback|mcp__discord-bridge__.+)$/;

const TOOL_STYLE: Record<string, { icon: string; key?: string }> = {
  Read: { icon: "📄", key: "file_path" },
  Edit: { icon: "✏️", key: "file_path" },
  MultiEdit: { icon: "✏️", key: "file_path" },
  Write: { icon: "📝", key: "file_path" },
  NotebookEdit: { icon: "📓", key: "notebook_path" },
  Grep: { icon: "🔎", key: "pattern" },
  Glob: { icon: "🔎", key: "pattern" },
  WebFetch: { icon: "🌐", key: "url" },
  WebSearch: { icon: "🌐", key: "query" },
  Task: { icon: "🤖", key: "description" },
  Agent: { icon: "🤖", key: "description" },
  Skill: { icon: "🧩", key: "skill" },
  Bash: { icon: "💻" },
  TodoWrite: { icon: "📋" },
};

/** Successful results of these tools add nothing the call line didn't say. */
const QUIET_RESULTS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit", "TodoWrite", "Skill", "Agent", "Task"]);
/** Successful results of these are summarised as a line count. */
const COUNTED_RESULTS: Record<string, string> = { Read: "lines", Grep: "lines", Glob: "files" };

const TODO_MARK: Record<string, string> = { completed: "☑", in_progress: "◐", pending: "☐" };

function subtext(text: string): string {
  return `-# ${text.replace(/\n/g, " ")}`;
}

function scalar(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function compactArgs(input: unknown): string {
  if (typeof input !== "object" || input === null) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    const value = scalar(v) ?? (v === null || v === undefined ? undefined : JSON.stringify(v));
    if (value === undefined || value === "") continue;
    parts.push(`${k}: ${value}`);
  }
  return parts.join(", ");
}

function prettyName(name: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[1]} › ${m[2]}` : name;
}

function todos(input: unknown): string[] {
  const list = typeof input === "object" && input !== null ? (input as Record<string, unknown>).todos : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((t) => {
    const content = field(t, "content");
    if (!content) return [];
    return [`${TODO_MARK[field(t, "status") ?? ""] ?? "☐"} ${content}`];
  });
}

function askQuestions(input: unknown): string | undefined {
  const list = typeof input === "object" && input !== null ? (input as Record<string, unknown>).questions : undefined;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const blocks = list.flatMap((q) => {
    const question = field(q, "question");
    if (!question) return [];
    const header = field(q, "header");
    const multi = typeof q === "object" && q !== null && (q as Record<string, unknown>).multiSelect === true;
    const opts = typeof q === "object" && q !== null ? (q as Record<string, unknown>).options : undefined;
    const lines = [`**❓ ${header ? `${header}: ` : ""}${question}**${multi ? " _(pick any)_" : ""}`];
    if (Array.isArray(opts)) {
      opts.forEach((o, i) => {
        const label = field(o, "label");
        if (!label) return;
        const description = field(o, "description");
        lines.push(`${i + 1}. **${label}**${description ? ` — ${description}` : ""}`);
      });
    }
    return [lines.join("\n")];
  });
  return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}

function shortId(id: string): string {
  return id.replace(/[^A-Za-z0-9]/g, "").slice(-8) || "output";
}

function toPayloads(text: string, spaced = false): Payload[] {
  return chunkText(neutralizeMentions(text)).map((content, i) => (spaced && i === 0 ? { content, spaced } : { content }));
}

function lineCount(text: string): number {
  const trimmed = text.replace(/\n+$/, "");
  return trimmed === "" ? 0 : trimmed.split("\n").length;
}

/**
 * Renders one session's transcript events. It is stateful because a tool
 * result only carries its call's id, and how it is shown depends on the tool.
 */
export class TranscriptRenderer {
  private readonly tools = new Map<string, string>();
  private readonly limit: number;
  private readonly home: string | undefined;

  constructor(opts: RenderOptions = {}) {
    this.limit = opts.toolResultLimit ?? DEFAULT_TOOL_RESULT_LIMIT;
    this.home = opts.home;
  }

  render(event: TranscriptEvent): Payload[] {
    switch (event.type) {
      case "user_prompt":
        return toPayloads(`${event.isChannel ? "**💬 You (Discord)**" : "**🧑 You**"}\n${event.text}`, true);
      case "assistant_text":
        return toPayloads(`**🤖 Claude**\n${formatTables(event.text)}`, true);
      case "tool_call":
        this.tools.set(event.id, event.name);
        if (HIDDEN_TOOL_RE.test(event.name)) return [];
        return toPayloads(this.toolCall(event.name, event.input));
      case "tool_result":
        return this.toolResult(event);
      case "turn_end":
        return [];
    }
  }

  /** One-line summary of a tool call, without the subtext marker; undefined for hidden tools. */
  toolLine(name: string, input: unknown): string | undefined {
    if (HIDDEN_TOOL_RE.test(name)) return undefined;
    const style = TOOL_STYLE[name];
    const head = `${style?.icon ?? (name.startsWith("mcp__") ? "🔌" : "🔧")} **${prettyName(name)}**`;
    let detail: string | undefined;
    if (name === "Bash") detail = field(input, "description") ?? field(input, "command");
    else if (name === "TodoWrite") detail = undefined;
    else detail = (style?.key ? field(input, style.key) : undefined) ?? (compactArgs(input) || undefined);
    if (!detail) return head;
    return `${head} ${inlineCode(truncate(this.path(detail.split("\n")[0] ?? ""), 120))}`;
  }

  private path(text: string): string {
    return this.home && text.startsWith(`${this.home}/`) ? `~${text.slice(this.home.length)}` : text;
  }

  private toolCall(name: string, input: unknown): string {
    const style = TOOL_STYLE[name];
    const head = `${style?.icon ?? (name.startsWith("mcp__") ? "🔌" : "🔧")} **${prettyName(name)}**`;
    if (name === "Bash") {
      const description = field(input, "description");
      const command = field(input, "command") ?? "";
      const line = subtext(description ? `${head} · ${truncate(description, INLINE_LIMIT)}` : head);
      return command ? `${line}\n${codeBlock(truncate(command, BASH_COMMAND_LIMIT), "sh")}` : line;
    }
    if (name === "AskUserQuestion") {
      const rendered = askQuestions(input);
      if (rendered) return rendered;
    }
    if (name === "TodoWrite") {
      const items = todos(input);
      return [subtext(`${head}`), ...items.map((t) => subtext(truncate(t, INLINE_LIMIT)))].join("\n");
    }
    const value = style?.key ? field(input, style.key) : undefined;
    const detail = value ?? compactArgs(input);
    if (!detail) return subtext(head);
    return subtext(`${head} ${inlineCode(truncate(this.path(detail), INLINE_LIMIT))}`);
  }

  private toolResult(event: Extract<TranscriptEvent, { type: "tool_result" }>): Payload[] {
    const name = this.tools.get(event.toolUseId);
    this.tools.delete(event.toolUseId);
    if (name !== undefined && HIDDEN_TOOL_RE.test(name)) return [];
    const text = event.text;
    if (event.isError) {
      if (text.trim() === "") return toPayloads(subtext("↳ ❌ failed"));
      return this.block(subtext("↳ ❌ error"), text, event.toolUseId);
    }
    if (text.trim() === "") return [];
    if (name !== undefined && QUIET_RESULTS.has(name)) return [];
    const unit = name !== undefined ? COUNTED_RESULTS[name] : undefined;
    if (unit) return toPayloads(subtext(`↳ ${lineCount(text)} ${unit}`));
    return this.block(subtext("↳ output"), text, event.toolUseId);
  }

  private block(header: string, text: string, id: string): Payload[] {
    if (text.length <= this.limit) return toPayloads(`${header}\n${codeBlock(text)}`);
    const preview = text.slice(0, sliceSafe(text, this.limit));
    const payloads = toPayloads(`${header}\n${codeBlock(preview)}\n${subtext("… truncated, full output attached")}`);
    const last = payloads[payloads.length - 1];
    if (last) last.files = [{ name: `tool-result-${shortId(id)}.txt`, data: text }];
    return payloads;
  }
}

/** Stateless rendering of a single event; tool results render without knowing their tool. */
export function renderEvent(event: TranscriptEvent, opts: RenderOptions = {}): Payload[] {
  return new TranscriptRenderer(opts).render(event);
}

/** The block posted when a subagent finishes: a header line, then its report as normal text. */
export function renderSubagentFinish(
  agentType: string,
  description: string,
  duration: string | undefined,
  report: string | undefined,
  limit = 3000,
): Payload[] {
  const header = `**✅ ${agentType} finished** · ${description}${duration ? ` · ${duration}` : ""}`;
  const body = report?.trim() ? formatTables(report.trim()) : "";
  if (body.length <= limit) return toPayloads(body ? `${header}\n${body}` : header, true);
  const preview = body.slice(0, sliceSafe(body, limit));
  const payloads = toPayloads(`${header}\n${preview}\n${subtext("… full report attached")}`, true);
  const last = payloads[payloads.length - 1];
  if (last) last.files = [{ name: "agent-report.md", data: report ?? "" }];
  return payloads;
}

export function threadTitle(cwd: string, date: Date = new Date()): string {
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const suffix = ` · ${time}`;
  const name = basename(cwd) || cwd || "session";
  return `${truncate(name, THREAD_TITLE_LIMIT - suffix.length)}${suffix}`;
}
