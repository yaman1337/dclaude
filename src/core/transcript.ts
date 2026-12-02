export type TranscriptEvent =
  | { type: "user_prompt"; text: string; isChannel: boolean }
  | { type: "assistant_text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; toolUseId: string; text: string; isError: boolean }
  | { type: "turn_end"; durationMs?: number; interrupted: boolean };

type Obj = Record<string, unknown>;

const CHANNEL_RE = /^\s*<channel\b[^>]*>([\s\S]*?)(?:<\/channel>)?\s*$/;
const COMMAND_NAME_RE = /<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;

const INTERRUPT_PREFIX = "[Request interrupted by user";

const SKIPPED_PREFIXES = [
  "<local-command-",
  "<bash-",
  "<task-notification>",
  "<agent-message",
  "<system-reminder>",
  "[Request interrupted by user",
];

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export interface ParseOptions {
  /** Subagent transcripts are all sidechain entries; read them anyway. */
  sidechain?: boolean;
}

export function parseLine(line: string, opts: ParseOptions = {}): TranscriptEvent[] {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObj(entry) || (entry.isSidechain === true && !opts.sidechain)) return [];
  if (entry.type === "system" && entry.subtype === "turn_duration") {
    const ms = entry.durationMs;
    return [{ type: "turn_end", interrupted: false, ...(typeof ms === "number" && ms >= 0 ? { durationMs: ms } : {}) }];
  }
  if (!isObj(entry.message)) return [];
  try {
    if (entry.type === "user") return parseUser(entry, entry.message.content);
    if (entry.type === "assistant") return parseAssistant(entry.message.content);
  } catch {
    return [];
  }
  return [];
}

function parseUser(entry: Obj, content: unknown): TranscriptEvent[] {
  if (typeof content === "string") return userPrompt(entry, content);
  if (!Array.isArray(content)) return [];
  const events: TranscriptEvent[] = [];
  const texts: string[] = [];
  for (const block of content) {
    if (!isObj(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
      events.push({
        type: "tool_result",
        toolUseId: block.tool_use_id,
        text: resultText(block.content),
        isError: block.is_error === true,
      });
    }
  }
  if (texts.length > 0) events.push(...userPrompt(entry, texts.join("\n\n")));
  return events;
}

function userPrompt(entry: Obj, raw: string): TranscriptEvent[] {
  const channel = CHANNEL_RE.exec(raw);
  if (channel) return [{ type: "user_prompt", text: (channel[1] ?? "").trim(), isChannel: true }];
  if (entry.isMeta === true || entry.isCompactSummary === true) return [];
  const text = raw.trim();
  if (text.startsWith(INTERRUPT_PREFIX)) return [{ type: "turn_end", interrupted: true }];
  if (text === "" || SKIPPED_PREFIXES.some((p) => text.startsWith(p))) return [];
  const command = COMMAND_NAME_RE.exec(text);
  if (command) {
    const args = COMMAND_ARGS_RE.exec(text)?.[1]?.trim() ?? "";
    const name = (command[1] ?? "").trim();
    return [{ type: "user_prompt", text: args ? `${name} ${args}` : name, isChannel: false }];
  }
  return [{ type: "user_prompt", text, isChannel: false }];
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Obj => isObj(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n");
}

function parseAssistant(content: unknown): TranscriptEvent[] {
  if (typeof content === "string") return content.trim() ? [{ type: "assistant_text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const events: TranscriptEvent[] = [];
  for (const block of content) {
    if (!isObj(block)) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      events.push({ type: "assistant_text", text: block.text });
    } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      events.push({ type: "tool_call", id: block.id, name: block.name, input: block.input ?? {} });
    }
  }
  return events;
}
