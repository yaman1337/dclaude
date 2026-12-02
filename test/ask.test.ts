import { describe, expect, test } from "bun:test";
import { hookOutput, run, type AskDeps } from "../src/hooks/ask.ts";
import { parseLine, type AskAnswer } from "../src/shared/protocol.ts";

const toolInput = {
  questions: [{ question: "Approve?", header: "Test", multiSelect: false, options: [{ label: "Approve", description: "yes" }, { label: "Reject" }] }],
};
const stdin = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: toolInput, ...over });

function deps(reply: AskAnswer | undefined | Error, sent: string[] = []): AskDeps {
  return {
    socketPath: "/nope.sock",
    waitMs: 1000,
    requestId: () => "r1",
    exchange: async (_path, line) => {
      sent.push(line);
      if (reply instanceof Error) throw reply;
      return reply;
    },
    log: () => {},
  };
}

describe("ask hook", () => {
  test("sends the questions and prints allow with answers merged into the original input", async () => {
    const sent: string[] = [];
    const out = await run(stdin(), deps({ type: "ask_answer", request_id: "r1", answers: { "Approve?": "Reject" } }, sent));
    const req = parseLine(sent[0]!);
    expect(req.ok && req.message).toMatchObject({ type: "ask_request", request_id: "r1", session_id: "s1" });
    expect(JSON.parse(out)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: { ...toolInput, answers: { "Approve?": "Reject" } },
      },
    });
  });

  test("prints nothing so the terminal dialog runs when there is no answer, an error, or other input", async () => {
    expect(await run(stdin(), deps({ type: "ask_answer", request_id: "r1" }))).toBe("");
    expect(await run(stdin(), deps(undefined))).toBe("");
    expect(await run(stdin(), deps(new Error("ENOENT")))).toBe("");
    expect(await run(stdin({ tool_name: "Bash" }), deps({ type: "ask_answer", request_id: "r1", answers: {} }))).toBe("");
    expect(await run("not json", deps(undefined))).toBe("");
    expect(await run(stdin({ tool_input: { questions: [] } }), deps(undefined))).toBe("");
  });

  test("hookOutput keeps every original field", () => {
    expect(JSON.parse(hookOutput({ questions: [], extra: 1 }, { q: "a" })).hookSpecificOutput.updatedInput).toEqual({
      questions: [],
      extra: 1,
      answers: { q: "a" },
    });
  });
});

describe("ask protocol", () => {
  test("validates ask_request questions and ask_answer answers", () => {
    expect(parseLine(JSON.stringify({ type: "ask_request", request_id: "r", session_id: "s", questions: [] })).ok).toBe(false);
    expect(
      parseLine(JSON.stringify({ type: "ask_request", request_id: "r", session_id: "s", questions: [{ question: "q", options: [{}] }] })).ok,
    ).toBe(false);
    const ok = parseLine(
      JSON.stringify({ type: "ask_request", request_id: "r", session_id: "s", questions: [{ question: "q", options: [{ label: "a" }] }] }),
    );
    expect(ok.ok && ok.message).toEqual({
      type: "ask_request",
      request_id: "r",
      session_id: "s",
      questions: [{ question: "q", multiSelect: false, options: [{ label: "a" }] }],
    });
    expect(parseLine(JSON.stringify({ type: "ask_answer", request_id: "r", answers: { q: 1 } })).ok).toBe(false);
    expect(parseLine(JSON.stringify({ type: "ask_answer", request_id: "r" })).ok).toBe(true);
  });
});
