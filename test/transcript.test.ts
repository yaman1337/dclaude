import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLine, type TranscriptEvent } from "../src/core/transcript.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "transcript.jsonl");
const lines = readFileSync(FIXTURE, "utf8").split("\n").filter((l) => l.trim() !== "");

function lineOfType(type: string): string {
  const line = lines.find((l) => JSON.parse(l).type === type);
  if (!line) throw new Error(`fixture has no ${type} line`);
  return line;
}

function user(content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "user", message: { role: "user", content }, ...extra });
}

function assistant(content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "assistant", message: { role: "assistant", content }, ...extra });
}

describe("fixture", () => {
  test("parses to the expected event stream", () => {
    expect(lines.flatMap((l) => parseLine(l))).toEqual<TranscriptEvent[]>([
      { type: "user_prompt", text: "Please list the files in the project.", isChannel: false },
      { type: "assistant_text", text: "Here is a short placeholder answer." },
      {
        type: "tool_call",
        id: "toolu_01Uy3rQVMp8jsjuRfBsVUeWE",
        name: "Bash",
        input: { command: "ls", description: "List files" },
      },
      { type: "tool_result", toolUseId: "toolu_01Uy3rQVMp8jsjuRfBsVUeWE", text: "README.md\nsrc", isError: false },
      {
        type: "tool_result",
        toolUseId: "toolu_01CRuz86yFVTSViXoz2pakxm",
        text: "Exit code 1\nplaceholder error",
        isError: true,
      },
      { type: "tool_result", toolUseId: "toolu_016sAB6bneDwpvcgXEHk5Aiq", text: "placeholder tool output", isError: false },
      { type: "user_prompt", text: "What is shown in this screenshot?", isChannel: false },
      { type: "user_prompt", text: "/compact", isChannel: false },
      { type: "user_prompt", text: "Hello from the channel", isChannel: true },
    ]);
  });

  test.each([
    "session-owner",
    "permission-mode",
    "mode",
    "attachment",
    "file-history-snapshot",
    "api-request",
    "system",
    "queue-operation",
    "last-prompt",
  ])("ignores %s entries", (type) => {
    expect(parseLine(lineOfType(type))).toEqual([]);
  });

  test("ignores thinking-only assistant lines", () => {
    const line = lines.find((l) => JSON.parse(l).message?.content?.[0]?.type === "thinking");
    expect(line).toBeDefined();
    expect(parseLine(line!)).toEqual([]);
  });
});

describe("user entries", () => {
  test("skips isMeta, isCompactSummary and sidechain entries", () => {
    expect(parseLine(user("injected", { isMeta: true }))).toEqual([]);
    expect(parseLine(user([{ type: "text", text: "skill body" }], { isMeta: true }))).toEqual([]);
    expect(parseLine(user("summary", { isCompactSummary: true }))).toEqual([]);
    expect(parseLine(user("subagent prompt", { isSidechain: true }))).toEqual([]);
  });

  test("skips harness wrappers that the human did not type as a prompt", () => {
    for (const text of [
      "<local-command-stdout>Compacted</local-command-stdout>",
      "<local-command-caveat>Caveat</local-command-caveat>",
      "<bash-input>ls</bash-input>",
      "<bash-stdout>out</bash-stdout><bash-stderr></bash-stderr>",
      "<task-notification>\n<status>completed</status>\n</task-notification>",
      '<agent-message from="peer">hi</agent-message>',
      "   ",
    ]) {
      expect(parseLine(user(text))).toEqual([]);
    }
  });

  test("turns an interrupt marker into an interrupted turn end", () => {
    for (const text of ["[Request interrupted by user]", "[Request interrupted by user for tool use]"]) {
      expect(parseLine(user(text))).toEqual([{ type: "turn_end", interrupted: true }]);
    }
  });

  test("turns a turn_duration system entry into a turn end", () => {
    const line = JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 98851, isMeta: false });
    expect(parseLine(line)).toEqual([{ type: "turn_end", interrupted: false, durationMs: 98851 }]);
    const sidechain = JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 1, isSidechain: true });
    expect(parseLine(sidechain)).toEqual([]);
    expect(parseLine(JSON.stringify({ type: "system", subtype: "stop_hook_summary" }))).toEqual([]);
  });

  test("renders slash commands from command-name wrappers", () => {
    const text = "<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args>  42 </command-args>";
    expect(parseLine(user(text))).toEqual([{ type: "user_prompt", text: "/review 42", isChannel: false }]);
  });

  test("strips the channel wrapper and flags isChannel even on meta entries", () => {
    const text = '<channel source="discord" chat_id="1">\n  hi there \n</channel>';
    const expected: TranscriptEvent[] = [{ type: "user_prompt", text: "hi there", isChannel: true }];
    expect(parseLine(user(text))).toEqual(expected);
    expect(parseLine(user([{ type: "text", text }], { isMeta: true }))).toEqual(expected);
  });

  test("joins text blocks and ignores images", () => {
    const content = [
      { type: "text", text: "first" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
      { type: "text", text: "second" },
    ];
    expect(parseLine(user(content))).toEqual([{ type: "user_prompt", text: "first\n\nsecond", isChannel: false }]);
  });

  test("handles tool_result string, array and missing content", () => {
    const content = [
      { type: "tool_result", tool_use_id: "a", content: "plain" },
      {
        type: "tool_result",
        tool_use_id: "b",
        content: [{ type: "text", text: "one" }, { type: "image", source: {} }, { type: "text", text: "two" }],
        is_error: true,
      },
      { type: "tool_result", tool_use_id: "c", content: [{ type: "tool_reference", tool_name: "X" }] },
      { type: "tool_result", tool_use_id: "d" },
      { type: "tool_result", content: "no id" },
    ];
    expect(parseLine(user(content))).toEqual([
      { type: "tool_result", toolUseId: "a", text: "plain", isError: false },
      { type: "tool_result", toolUseId: "b", text: "one\ntwo", isError: true },
      { type: "tool_result", toolUseId: "c", text: "", isError: false },
      { type: "tool_result", toolUseId: "d", text: "", isError: false },
    ]);
  });
});

describe("assistant entries", () => {
  test("emits one event per block in order and drops thinking", () => {
    const content = [
      { type: "thinking", thinking: "hmm", signature: "s" },
      { type: "redacted_thinking", data: "x" },
      { type: "text", text: "Looking." },
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/tmp/x" } },
      { type: "text", text: "  " },
    ];
    expect(parseLine(assistant(content))).toEqual([
      { type: "assistant_text", text: "Looking." },
      { type: "tool_call", id: "t1", name: "Read", input: { file_path: "/tmp/x" } },
    ]);
  });

  test("skips sidechain assistant entries", () => {
    expect(parseLine(assistant([{ type: "text", text: "sub" }], { isSidechain: true }))).toEqual([]);
  });
});

describe("defensive parsing", () => {
  test.each([
    "",
    "not json",
    "{",
    "null",
    "42",
    '"string"',
    "[]",
    '{"type":"user"}',
    '{"type":"user","message":null}',
    '{"type":"user","message":{"content":42}}',
    '{"type":"user","message":{"content":[null,1,"x",{"type":"tool_result","tool_use_id":5}]}}',
    '{"type":"assistant","message":{"content":{"type":"text"}}}',
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":1,"name":"X"},{"type":"text","text":7}]}}',
    '{"type":"brand-new-type","message":{"content":"hi"}}',
  ])("returns [] for %p", (line) => {
    expect(parseLine(line)).toEqual([]);
  });
});
