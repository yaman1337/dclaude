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

export type HookMessage = HookSessionStart | HookSessionEnd;
export type ChannelToDaemon = ChannelHello | Reply | PermissionRequest;
export type DaemonToChannel = Inbound | PermissionVerdict;
export type Message = HookMessage | ChannelToDaemon | DaemonToChannel;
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
    default:
      return { ok: false, error: `unknown message type: ${JSON.stringify(value.type)}` };
  }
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
