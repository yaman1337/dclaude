export interface HookSessionStart {
  type: "hook_session_start";
  session_id: string;
  transcript_path: string;
  cwd: string;
  claude_pid: number;
}

export interface HookSessionEnd {
  type: "hook_session_end";
  session_id: string;
}

export interface ChannelHello {
  type: "channel_hello";
  claude_pid: number;
}

export interface Reply {
  type: "reply";
  text: string;
}

export interface PermissionRequest {
  type: "permission_request";
  request_id: string;
  tool_name: string;
  description: string;
  input_preview: string;
}

export interface Inbound {
  type: "inbound";
  content: string;
  meta: Record<string, string>;
}

export interface PermissionVerdict {
  type: "permission_verdict";
  request_id: string;
  behavior: "allow" | "deny";
}

export interface AskOption {
  label: string;
  description?: string;
}

export interface AskQuestion {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: AskOption[];
}

/** From the AskUserQuestion PreToolUse hook: ask these in Discord, or tell it to fall back to the terminal. */
export interface AskRequest {
  type: "ask_request";
  request_id: string;
  session_id: string;
  questions: AskQuestion[];
}

/** To the waiting hook: question text -> chosen label(s), or `answers` omitted to use the terminal dialog. */
export interface AskAnswer {
  type: "ask_answer";
  request_id: string;
  answers?: Record<string, string>;
}

export type HookMessage = HookSessionStart | HookSessionEnd | AskRequest;
export type ChannelToDaemon = ChannelHello | Reply | PermissionRequest;
export type DaemonToChannel = Inbound | PermissionVerdict;
export type Message = HookMessage | ChannelToDaemon | DaemonToChannel | AskAnswer;
export type MessageType = Message["type"];

export type ParseResult =
  | { ok: true; message: Message }
  | { ok: false; error: string };

const META_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isSafeMetaKey(key: string): boolean {
  return META_KEY_RE.test(key);
}

export function sanitizeMeta(meta: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (isSafeMetaKey(key) && typeof value === "string") out[key] = value;
  }
  return out;
}

export function encode(message: Message): string {
  return JSON.stringify(message) + "\n";
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function missingString(o: Obj, fields: string[]): string | undefined {
  return fields.find((f) => typeof o[f] !== "string");
}

function isPid(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

export function validateMessage(value: unknown): ParseResult {
  if (!isObj(value)) return { ok: false, error: "message is not an object" };
  const bad = (field: string): ParseResult => ({
    ok: false,
    error: `${String(value.type)}: invalid or missing field '${field}'`,
  });
  const s = (f: string) => value[f] as string;

  switch (value.type) {
    case "hook_session_start": {
      const m = missingString(value, ["session_id", "transcript_path", "cwd"]);
      if (m) return bad(m);
      if (!isPid(value.claude_pid)) return bad("claude_pid");
      return {
        ok: true,
        message: {
          type: value.type,
          session_id: s("session_id"),
          transcript_path: s("transcript_path"),
          cwd: s("cwd"),
          claude_pid: value.claude_pid,
        },
      };
    }
    case "hook_session_end": {
      const m = missingString(value, ["session_id"]);
      if (m) return bad(m);
      return { ok: true, message: { type: value.type, session_id: s("session_id") } };
    }
    case "channel_hello": {
      if (!isPid(value.claude_pid)) return bad("claude_pid");
      return { ok: true, message: { type: value.type, claude_pid: value.claude_pid } };
    }
    case "reply": {
      const m = missingString(value, ["text"]);
      if (m) return bad(m);
      return { ok: true, message: { type: value.type, text: s("text") } };
    }
    case "permission_request": {
      const m = missingString(value, ["request_id", "tool_name", "description", "input_preview"]);
      if (m) return bad(m);
      return {
        ok: true,
        message: {
          type: value.type,
          request_id: s("request_id"),
          tool_name: s("tool_name"),
          description: s("description"),
          input_preview: s("input_preview"),
        },
      };
    }
    case "inbound": {
      const m = missingString(value, ["content"]);
      if (m) return bad(m);
      if (!isObj(value.meta)) return bad("meta");
      for (const [key, v] of Object.entries(value.meta)) {
        if (!isSafeMetaKey(key) || typeof v !== "string") return bad(`meta.${key}`);
      }
      return {
        ok: true,
        message: {
          type: value.type,
          content: s("content"),
          meta: { ...(value.meta as Record<string, string>) },
        },
      };
    }
    case "permission_verdict": {
      const m = missingString(value, ["request_id"]);
      if (m) return bad(m);
      if (value.behavior !== "allow" && value.behavior !== "deny") return bad("behavior");
      return {
        ok: true,
        message: { type: value.type, request_id: s("request_id"), behavior: value.behavior },
      };
    }
    case "ask_request": {
      const m = missingString(value, ["request_id", "session_id"]);
      if (m) return bad(m);
      const questions = parseQuestions(value.questions);
      if (!questions) return bad("questions");
      return {
        ok: true,
        message: { type: value.type, request_id: s("request_id"), session_id: s("session_id"), questions },
      };
    }
    case "ask_answer": {
      const m = missingString(value, ["request_id"]);
      if (m) return bad(m);
      if (value.answers === undefined) return { ok: true, message: { type: value.type, request_id: s("request_id") } };
      if (!isObj(value.answers) || !Object.values(value.answers).every((v) => typeof v === "string")) {
        return bad("answers");
      }
      return {
        ok: true,
        message: {
          type: value.type,
          request_id: s("request_id"),
          answers: { ...(value.answers as Record<string, string>) },
        },
      };
    }
    default:
      return { ok: false, error: `unknown message type: ${JSON.stringify(value.type)}` };
  }
}

/** Validates AskUserQuestion's `questions` input; undefined when it is not usable. */
export function parseQuestions(value: unknown): AskQuestion[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: AskQuestion[] = [];
  for (const q of value) {
    if (!isObj(q) || typeof q.question !== "string" || q.question === "" || !Array.isArray(q.options)) return undefined;
    const options: AskOption[] = [];
    for (const o of q.options) {
      if (!isObj(o) || typeof o.label !== "string" || o.label === "") return undefined;
      options.push(typeof o.description === "string" ? { label: o.label, description: o.description } : { label: o.label });
    }
    if (options.length === 0) return undefined;
    out.push({
      question: q.question,
      ...(typeof q.header === "string" && q.header !== "" ? { header: q.header } : {}),
      multiSelect: q.multiSelect === true,
      options,
    });
  }
  return out;
}

export function parseLine(line: string): ParseResult {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (err) {
    return { ok: false, error: `invalid JSON: ${(err as Error).message}` };
  }
  return validateMessage(value);
}

export interface LineDecoderOptions {
  onError?: (error: string, line: string) => void;
}

export class LineDecoder {
  private buffer = "";
  private readonly utf8 = new TextDecoder();
  private readonly onError: ((error: string, line: string) => void) | undefined;

  constructor(options: LineDecoderOptions = {}) {
    this.onError = options.onError;
  }

  push(chunk: string | Uint8Array): Message[] {
    this.buffer += typeof chunk === "string" ? chunk : this.utf8.decode(chunk, { stream: true });
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    return this.parseAll(lines);
  }

  /** Flushes any buffered partial line, e.g. when the socket closes. */
  end(): Message[] {
    const rest = this.buffer + this.utf8.decode();
    this.buffer = "";
    return this.parseAll([rest]);
  }

  private parseAll(lines: string[]): Message[] {
    const out: Message[] = [];
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.trim() === "") continue;
      const result = parseLine(line);
      if (result.ok) out.push(result.message);
      else this.onError?.(result.error, line);
    }
    return out;
  }
}
