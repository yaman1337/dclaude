import { basename } from "node:path";
import { MAX_CONTENT_LENGTH, type Payload } from "../daemon/sendQueue.ts";
import type { TranscriptEvent } from "./transcript.ts";

export interface RenderOptions {
  toolResultLimit?: number;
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

const SUMMARY_FIELDS: Record<string, string> = {
  Read: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  Write: "file_path",
  NotebookEdit: "notebook_path",
  Grep: "pattern",
  Glob: "pattern",
  WebFetch: "url",
  WebSearch: "query",
  Task: "description",
  Agent: "description",
};

function toolSummary(name: string, input: unknown): string {
  if (name === "Bash") {
    const command = field(input, "command");
    if (command) return `\n${codeBlock(truncate(command, BASH_COMMAND_LIMIT), "sh")}`;
  }
  const key = SUMMARY_FIELDS[name];
  const value = key ? field(input, key) : undefined;
  if (value) return ` ${inlineCode(truncate(value, INLINE_LIMIT))}`;
  let json: string | undefined;
  try {
    json = JSON.stringify(input);
  } catch {
    json = undefined;
  }
  if (!json || json === "{}" || json === "null") return "";
  return ` ${inlineCode(truncate(json, INLINE_LIMIT))}`;
}

function shortId(id: string): string {
  return id.replace(/[^A-Za-z0-9]/g, "").slice(-8) || "output";
}

function toPayloads(text: string): Payload[] {
  return chunkText(neutralizeMentions(text)).map((content) => ({ content }));
}

function renderToolResult(event: Extract<TranscriptEvent, { type: "tool_result" }>, limit: number): Payload[] {
  const header = event.isError ? "↳ ❌ result" : "↳ result";
  if (event.text.trim() === "") return toPayloads(event.isError ? "↳ ❌ (no output)" : "↳ (no output)");
  if (event.text.length <= limit) return toPayloads(`${header}\n${codeBlock(event.text)}`);
  const preview = event.text.slice(0, sliceSafe(event.text, limit));
  const payloads = toPayloads(`${header}\n${codeBlock(preview)}\n… truncated, full output attached`);
  const last = payloads[payloads.length - 1];
  if (last) last.files = [{ name: `tool-result-${shortId(event.toolUseId)}.txt`, data: event.text }];
  return payloads;
}

export function renderEvent(event: TranscriptEvent, opts: RenderOptions = {}): Payload[] {
  switch (event.type) {
    case "user_prompt":
      return toPayloads(`${event.isChannel ? "**💬 You (Discord)**" : "**🧑 You**"}\n${event.text}`);
    case "assistant_text":
      return toPayloads(`**🤖 Claude**\n${event.text}`);
    case "tool_call":
      return toPayloads(`🔧 ${inlineCode(event.name)}${toolSummary(event.name, event.input)}`);
    case "tool_result":
      return renderToolResult(event, opts.toolResultLimit ?? DEFAULT_TOOL_RESULT_LIMIT);
  }
}

export function threadTitle(cwd: string, date: Date = new Date()): string {
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const suffix = ` · ${time}`;
  const name = basename(cwd) || cwd || "session";
  return `${truncate(name, THREAD_TITLE_LIMIT - suffix.length)}${suffix}`;
}
