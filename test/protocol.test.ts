import { describe, expect, test } from "bun:test";
import {
  encode,
  isSafeMetaKey,
  LineDecoder,
  parseLine,
  sanitizeMeta,
  type Message,
} from "../src/shared/protocol.ts";

const samples: Message[] = [
  {
    type: "hook_session_start",
    session_id: "s1",
    transcript_path: "/tmp/t.jsonl",
    cwd: "/work",
    claude_pid: 4242,
  },
  { type: "hook_session_end", session_id: "s1" },
  { type: "channel_hello", claude_pid: 4242 },
  { type: "reply", text: "hello\nworld" },
  {
    type: "permission_request",
    request_id: "r1",
    tool_name: "Bash",
    description: "run ls",
    input_preview: "ls -la",
  },
  { type: "inbound", content: "hi", meta: { user: "alice", chat_id: "123" } },
  { type: "permission_verdict", request_id: "r1", behavior: "deny" },
];

function collect() {
  const errors: { error: string; line: string }[] = [];
  const decoder = new LineDecoder({ onError: (error, line) => errors.push({ error, line }) });
  return { decoder, errors };
}

describe("encode", () => {
  test("emits a single JSON object followed by one newline", () => {
    for (const msg of samples) {
      const out = encode(msg);
      expect(out.endsWith("\n")).toBe(true);
      expect(out.indexOf("\n")).toBe(out.length - 1);
      expect(JSON.parse(out)).toEqual(msg);
    }
  });

  test("round-trips every message type through the decoder", () => {
    const { decoder, errors } = collect();
    expect(decoder.push(samples.map(encode).join(""))).toEqual(samples);
    expect(errors).toEqual([]);
  });
});

describe("LineDecoder", () => {
  test("reassembles a line split across chunks", () => {
    const { decoder } = collect();
    const line = encode({ type: "reply", text: "split me" });
    expect(decoder.push(line.slice(0, 7))).toEqual([]);
    expect(decoder.push(line.slice(7, 15))).toEqual([]);
    expect(decoder.push(line.slice(15))).toEqual([{ type: "reply", text: "split me" }]);
  });

  test("holds a trailing partial line until it completes", () => {
    const { decoder } = collect();
    const a = encode({ type: "hook_session_end", session_id: "a" });
    const b = encode({ type: "hook_session_end", session_id: "b" });
    expect(decoder.push(a + b.slice(0, 10))).toEqual([{ type: "hook_session_end", session_id: "a" }]);
    expect(decoder.push(b.slice(10))).toEqual([{ type: "hook_session_end", session_id: "b" }]);
  });

  test("end() flushes an unterminated final line", () => {
    const { decoder } = collect();
    expect(decoder.push('{"type":"reply","text":"x"}')).toEqual([]);
    expect(decoder.end()).toEqual([{ type: "reply", text: "x" }]);
    expect(decoder.end()).toEqual([]);
  });

  test("decodes multi-byte UTF-8 split across Uint8Array chunks", () => {
    const { decoder, errors } = collect();
    const bytes = new TextEncoder().encode(encode({ type: "reply", text: "héllo 🎉 日本" }));
    const out: Message[] = [];
    for (let i = 0; i < bytes.length; i++) out.push(...decoder.push(bytes.subarray(i, i + 1)));
    expect(out).toEqual([{ type: "reply", text: "héllo 🎉 日本" }]);
    expect(errors).toEqual([]);
  });

  test("drops and reports malformed lines without throwing", () => {
    const { decoder, errors } = collect();
    const good = encode({ type: "reply", text: "ok" });
    const input = ["not json\n", "[1,2]\n", '{"type":"nope"}\n', '{"text":"no type"}\n', good].join("");
    expect(decoder.push(input)).toEqual([{ type: "reply", text: "ok" }]);
    expect(errors.map((e) => e.line)).toEqual([
      "not json",
      "[1,2]",
      '{"type":"nope"}',
      '{"text":"no type"}',
    ]);
    expect(errors[2]?.error).toContain("unknown message type");
  });

  test("skips blank lines and tolerates CRLF", () => {
    const { decoder, errors } = collect();
    expect(decoder.push('\n  \n{"type":"reply","text":"a"}\r\n')).toEqual([{ type: "reply", text: "a" }]);
    expect(errors).toEqual([]);
  });

  test("works without an onError callback", () => {
    const decoder = new LineDecoder();
    expect(() => decoder.push("garbage\n")).not.toThrow();
  });
});

describe("field validation", () => {
  const rejects: [string, unknown][] = [
    ["start pid as string", { type: "hook_session_start", session_id: "s", transcript_path: "t", cwd: "c", claude_pid: "1" }],
    ["start missing cwd", { type: "hook_session_start", session_id: "s", transcript_path: "t", claude_pid: 1 }],
    ["end session_id number", { type: "hook_session_end", session_id: 1 }],
    ["hello non-integer pid", { type: "channel_hello", claude_pid: 1.5 }],
    ["reply missing text", { type: "reply" }],
    ["permission_request missing input_preview", { type: "permission_request", request_id: "r", tool_name: "t", description: "d" }],
    ["inbound meta missing", { type: "inbound", content: "c" }],
    ["inbound meta array", { type: "inbound", content: "c", meta: [] }],
    ["inbound meta non-string value", { type: "inbound", content: "c", meta: { a: 1 } }],
    ["inbound meta unsafe key", { type: "inbound", content: "c", meta: { "bad-key": "v" } }],
    ["verdict bad behavior", { type: "permission_verdict", request_id: "r", behavior: "maybe" }],
  ];

  for (const [name, value] of rejects) {
    test(`rejects ${name}`, () => {
      const result = parseLine(JSON.stringify(value));
      expect(result.ok).toBe(false);
    });
  }

  test("strips unknown extra fields", () => {
    const result = parseLine('{"type":"reply","text":"t","extra":1}');
    expect(result).toEqual({ ok: true, message: { type: "reply", text: "t" } });
  });

  test("accepts empty meta", () => {
    expect(parseLine('{"type":"inbound","content":"c","meta":{}}').ok).toBe(true);
  });
});

describe("meta helpers", () => {
  test("isSafeMetaKey", () => {
    for (const k of ["a", "_x", "chat_id", "A1_b2"]) expect(isSafeMetaKey(k)).toBe(true);
    for (const k of ["", "1a", "a-b", "a b", "a.b", 'a"b', "é"]) expect(isSafeMetaKey(k)).toBe(false);
  });

  test("sanitizeMeta drops unsafe keys and non-string values", () => {
    expect(sanitizeMeta({ ok: "1", "bad-key": "2", num: 3, _u: "4" })).toEqual({ ok: "1", _u: "4" });
  });
});
