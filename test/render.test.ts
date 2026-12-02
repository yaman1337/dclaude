import { describe, expect, test } from "bun:test";
import { chunkText, formatTables, neutralizeMentions, renderEvent, renderSubagentFinish, threadTitle, TranscriptRenderer } from "../src/core/render.ts";
import type { TranscriptEvent } from "../src/core/transcript.ts";

function contents(event: TranscriptEvent, opts?: Parameters<typeof renderEvent>[1]): string[] {
  return renderEvent(event, opts).map((p) => p.content ?? "");
}

function fenceBalanced(chunk: string): boolean {
  return chunk.split("\n").filter((l) => l.trimStart().startsWith("```")).length % 2 === 0;
}

describe("chunkText", () => {
  test("returns short text unchanged", () => {
    expect(chunkText("hello\nworld")).toEqual(["hello\nworld"]);
  });

  test("returns nothing for empty text", () => {
    expect(chunkText("")).toEqual([]);
  });

  test("splits on newline boundaries", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line-${i}`.padEnd(30, "x"));
    const chunks = chunkText(lines.join("\n"), 100);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(100);
      for (const line of chunk.split("\n")) expect(lines).toContain(line);
    }
    expect(chunks.join("\n")).toBe(lines.join("\n"));
  });

  test("hard-splits lines longer than the limit", () => {
    const chunks = chunkText("a".repeat(250), 100);
    expect(chunks).toEqual(["a".repeat(100), "a".repeat(100), "a".repeat(50)]);
  });

  test("does not split surrogate pairs", () => {
    const chunks = chunkText("😀".repeat(60), 25);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(25);
    expect(chunks.join("")).toBe("😀".repeat(60));
  });

  test("closes and reopens code fences across splits", () => {
    const body = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join("\n");
    const text = `intro\n\`\`\`ts\n${body}\n\`\`\`\noutro`;
    const chunks = chunkText(text, 200);
    expect(chunks.length).toBeGreaterThan(2);
    for (const [i, chunk] of chunks.entries()) {
      expect(chunk.length).toBeLessThanOrEqual(200);
      expect(fenceBalanced(chunk)).toBe(true);
      if (i > 0 && i < chunks.length - 1) expect(chunk.startsWith("```ts\n")).toBe(true);
    }
    expect(chunks[chunks.length - 1]?.endsWith("outro")).toBe(true);
  });

  test("hard-split lines inside a fence stay fenced", () => {
    const chunks = chunkText(`\`\`\`\n${"b".repeat(500)}\n\`\`\``, 100);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(100);
      expect(chunk.startsWith("```")).toBe(true);
      expect(chunk.endsWith("```")).toBe(true);
    }
    expect(chunks.join("").replace(/```|\n/g, "")).toBe("b".repeat(500));
  });
});

describe("neutralizeMentions", () => {
  test("breaks everyone, here, user, nick and role mentions", () => {
    const out = neutralizeMentions("@everyone @here <@123> <@!456> <@&789>");
    expect(out).not.toContain("@everyone");
    expect(out).not.toContain("@here");
    expect(out).not.toMatch(/<@[!&]?\d+>/);
    expect(out.replace(/​/g, "")).toBe("@everyone @here <@123> <@!456> <@&789>");
  });
});

describe("renderEvent", () => {
  test("prefixes user prompts by origin", () => {
    expect(contents({ type: "user_prompt", text: "hi", isChannel: false })).toEqual(["**🧑 You**\nhi"]);
    expect(contents({ type: "user_prompt", text: "hi", isChannel: true })).toEqual(["**💬 You (Discord)**\nhi"]);
  });

  test("prefixes assistant text and chunks long replies", () => {
    const text = Array.from({ length: 300 }, (_, i) => `paragraph ${i} of the reply`).join("\n");
    const out = contents({ type: "assistant_text", text });
    expect(out[0]?.startsWith("**🤖 Claude**\n")).toBe(true);
    expect(out.length).toBeGreaterThan(1);
    for (const c of out) expect(c.length).toBeLessThanOrEqual(2000);
  });

  test("neutralises mentions in all content", () => {
    const events: TranscriptEvent[] = [
      { type: "user_prompt", text: "@everyone <@1>", isChannel: false },
      { type: "assistant_text", text: "@here <@&2>" },
      { type: "tool_call", id: "t", name: "Bash", input: { command: "echo @everyone" } },
      { type: "tool_result", toolUseId: "t", text: "@everyone <@!3>", isError: false },
    ];
    for (const event of events) {
      for (const c of contents(event)) {
        expect(c).not.toMatch(/@(everyone|here)/);
        expect(c).not.toMatch(/<@[!&]?\d+>/);
      }
    }
  });

  test("summarises Bash calls as a dim header line and a code block", () => {
    const [out] = contents({ type: "tool_call", id: "t", name: "Bash", input: { command: "ls -la", description: "List files" } });
    expect(out).toBe("-# 💻 **Bash** · List files\n```sh\nls -la\n```");
    const [bare] = contents({ type: "tool_call", id: "t", name: "Bash", input: { command: "ls" } });
    expect(bare).toBe("-# 💻 **Bash**\n```sh\nls\n```");
  });

  test("truncates long Bash commands", () => {
    const [out] = contents({ type: "tool_call", id: "t", name: "Bash", input: { command: "x".repeat(5000) } });
    expect(out?.length).toBeLessThan(1100);
    expect(out).toContain("…");
  });

  test("summarises common tools by their key field", () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["Read", { file_path: "/a/b.ts" }, "📄 **Read** `/a/b.ts`"],
      ["Edit", { file_path: "/a/c.ts", old_string: "x" }, "✏️ **Edit** `/a/c.ts`"],
      ["Write", { file_path: "/a/d.ts", content: "y" }, "📝 **Write** `/a/d.ts`"],
      ["Grep", { pattern: "foo.*bar", path: "src" }, "🔎 **Grep** `foo.*bar`"],
      ["Glob", { pattern: "**/*.ts" }, "🔎 **Glob** `**/*.ts`"],
      ["WebFetch", { url: "https://example.com", prompt: "p" }, "🌐 **WebFetch** `https://example.com`"],
      ["Task", { description: "find bugs", prompt: "long" }, "🤖 **Task** `find bugs`"],
      ["Agent", { description: "review", prompt: "long" }, "🤖 **Agent** `review`"],
    ];
    for (const [name, input, line] of cases) {
      expect(contents({ type: "tool_call", id: "t", name, input })).toEqual([`-# ${line}`]);
    }
  });

  test("shows paths under home as ~", () => {
    const r = new TranscriptRenderer({ home: "/Users/me" });
    const [p] = r.render({ type: "tool_call", id: "t", name: "Read", input: { file_path: "/Users/me/x/y.ts" } });
    expect(p?.content).toBe("-# 📄 **Read** `~/x/y.ts`");
  });

  test("falls back to compact key: value args, with MCP names prettified", () => {
    const [small] = contents({ type: "tool_call", id: "t", name: "Other", input: { a: 1, b: "two" } });
    expect(small).toBe("-# 🔧 **Other** `a: 1, b: two`");
    const [mcp] = contents({ type: "tool_call", id: "t", name: "mcp__github__get_issue", input: { n: 3 } });
    expect(mcp).toBe("-# 🔌 **github › get_issue** `n: 3`");
    const [big] = contents({ type: "tool_call", id: "t", name: "Other", input: { a: "z".repeat(1000) } });
    expect(big?.length).toBeLessThan(340);
    expect(big?.endsWith("…`")).toBe(true);
    expect(contents({ type: "tool_call", id: "t", name: "Other", input: {} })).toEqual(["-# 🔧 **Other**"]);
  });

  test("renders AskUserQuestion as a readable question with numbered options", () => {
    const [out] = contents({
      type: "tool_call",
      id: "t",
      name: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "Approve this?",
            header: "Test",
            multiSelect: false,
            options: [{ label: "Approve", description: "Do it" }, { label: "Reject" }],
          },
        ],
      },
    });
    expect(out).toBe("**❓ Test: Approve this?**\n1. **Approve** — Do it\n2. **Reject**");
  });

  test("renders TodoWrite as a checklist", () => {
    const [out] = contents({
      type: "tool_call",
      id: "t",
      name: "TodoWrite",
      input: { todos: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }, { content: "c", status: "pending" }] },
    });
    expect(out).toBe("-# 📋 **TodoWrite**\n-# ☑ a\n-# ◐ b\n-# ☐ c");
  });

  test("hides the bridge's own tools and their results", () => {
    const r = new TranscriptRenderer();
    expect(r.render({ type: "tool_call", id: "r1", name: "mcp__discord-bridge__reply", input: { text: "hi" } })).toEqual([]);
    expect(r.render({ type: "tool_result", toolUseId: "r1", text: "Sent to Discord.", isError: false })).toEqual([]);
    expect(r.render({ type: "tool_call", id: "s1", name: "ToolSearch", input: { query: "x" } })).toEqual([]);
    expect(r.render({ type: "tool_result", toolUseId: "s1", text: "", isError: false })).toEqual([]);
    r.render({ type: "tool_call", id: "r2", name: "mcp__discord-bridge__reply", input: { text: "hi" } });
    expect(r.render({ type: "tool_result", toolUseId: "r2", text: "No such tool", isError: true })).toEqual([]);
  });

  test("summarises or drops routine results by tool", () => {
    const r = new TranscriptRenderer();
    r.render({ type: "tool_call", id: "a", name: "Read", input: { file_path: "/x" } });
    expect(r.render({ type: "tool_result", toolUseId: "a", text: "1\n2\n3\n", isError: false })).toEqual([{ content: "-# ↳ 3 lines" }]);
    r.render({ type: "tool_call", id: "b", name: "Edit", input: { file_path: "/x" } });
    expect(r.render({ type: "tool_result", toolUseId: "b", text: "updated", isError: false })).toEqual([]);
    r.render({ type: "tool_call", id: "c", name: "Edit", input: { file_path: "/x" } });
    expect(r.render({ type: "tool_result", toolUseId: "c", text: "no match", isError: true })[0]?.content).toBe(
      "-# ↳ ❌ error\n```\nno match\n```",
    );
  });

  test("renders other tool results in a code block with an error marker", () => {
    expect(contents({ type: "tool_result", toolUseId: "t", text: "ok", isError: false })).toEqual([
      "-# ↳ output\n```\nok\n```",
    ]);
    expect(contents({ type: "tool_result", toolUseId: "t", text: "boom", isError: true })).toEqual([
      "-# ↳ ❌ error\n```\nboom\n```",
    ]);
  });

  test("drops empty successful results and marks empty failures", () => {
    expect(renderEvent({ type: "tool_result", toolUseId: "t", text: "  \n", isError: false })).toEqual([]);
    expect(contents({ type: "tool_result", toolUseId: "t", text: "", isError: true })).toEqual(["-# ↳ ❌ failed"]);
  });

  test("truncates long tool results and attaches the full output", () => {
    const text = "r".repeat(5000);
    const out = renderEvent({ type: "tool_result", toolUseId: "toolu_01ABCDEFGH", text, isError: false });
    expect(out).toHaveLength(1);
    const [payload] = out;
    expect(payload?.content?.length).toBeLessThanOrEqual(2000);
    expect(payload?.content).toContain("… truncated, full output attached");
    expect(payload?.content).toContain("r".repeat(1500));
    expect(payload?.content).not.toContain("r".repeat(1501));
    expect(payload?.files).toEqual([{ name: "tool-result-ABCDEFGH.txt", data: text }]);
  });

  test("tool result threshold is configurable", () => {
    const out = renderEvent({ type: "tool_result", toolUseId: "t1", text: "q".repeat(200), isError: false }, {
      toolResultLimit: 100,
    });
    expect(out[0]?.content).toContain("q".repeat(100));
    expect(out[0]?.content).not.toContain("q".repeat(101));
    expect(out[0]?.files?.[0]?.name).toBe("tool-result-t1.txt");
  });

  test("tool result containing fences cannot break out of its block", () => {
    const [out] = contents({ type: "tool_result", toolUseId: "t", text: "a\n```\nb", isError: false });
    expect(fenceBalanced(out ?? "")).toBe(true);
  });

  test("every payload fits the Discord limit", () => {
    const events: TranscriptEvent[] = [
      { type: "user_prompt", text: "u".repeat(9000), isChannel: false },
      { type: "assistant_text", text: `\`\`\`js\n${"x\n".repeat(3000)}\`\`\`` },
      { type: "tool_call", id: "t", name: "Bash", input: { command: "c".repeat(9000) } },
      { type: "tool_result", toolUseId: "t", text: "o".repeat(9000), isError: true },
    ];
    for (const event of events) {
      for (const c of contents(event, { toolResultLimit: 5000 })) {
        expect(c.length).toBeLessThanOrEqual(2000);
        expect(fenceBalanced(c)).toBe(true);
      }
    }
  });
});

describe("threadTitle", () => {
  test("formats basename and 24h local time", () => {
    expect(threadTitle("/home/me/projects/app", new Date(2026, 0, 2, 9, 5))).toBe("app · 09:05");
    expect(threadTitle("/home/me/projects/app/", new Date(2026, 0, 2, 23, 59))).toBe("app · 23:59");
  });

  test("caps the title at 100 chars", () => {
    const title = threadTitle(`/x/${"n".repeat(300)}`, new Date(2026, 0, 2, 14, 30));
    expect(title.length).toBeLessThanOrEqual(100);
    expect(title.endsWith(" · 14:30")).toBe(true);
  });

  test("handles the filesystem root", () => {
    expect(threadTitle("/", new Date(2026, 0, 2, 0, 0))).toBe("/ · 00:00");
  });
});

describe("formatTables", () => {
  test("turns a markdown table into an aligned code block", () => {
    const md = "Intro\n| Step | State |\n|---|:---:|\n| **Foundation** | Merged |\n| API | `wip` |\nOutro";
    expect(formatTables(md)).toBe(
      "Intro\n```\nStep        State\n──────────  ──────\nFoundation  Merged\nAPI         wip\n```\nOutro",
    );
  });

  test("renders wide tables as a bullet list", () => {
    const long = "x".repeat(70);
    const md = `| Step | What | State |\n|---|---|---|\n| Foundation | ${long} | Merged |`;
    expect(formatTables(md)).toBe(`• **Foundation** — What: ${long} · State: Merged`);
  });

  test("leaves pipes inside code fences and lone pipe lines alone", () => {
    const md = "```\n| a | b |\n|---|---|\n```\n| not a table |";
    expect(formatTables(md)).toBe(md);
  });
});

describe("subagent rendering", () => {
  test("toolLine is a single line and hides bookkeeping tools", () => {
    const r = new TranscriptRenderer({ home: "/Users/me" });
    expect(r.toolLine("Read", { file_path: "/Users/me/a.ts" })).toBe("📄 **Read** `~/a.ts`");
    expect(r.toolLine("Bash", { command: "ls\npwd", description: "List" })).toBe("💻 **Bash** `List`");
    expect(r.toolLine("Bash", { command: "ls\npwd" })).toBe("💻 **Bash** `ls`");
    expect(r.toolLine("SubagentHandback", { message: "x" })).toBeUndefined();
  });

  test("finish block has a header and the report as normal text; long reports are attached", () => {
    expect(renderSubagentFinish("verifier", "check P1", "2m 10s", "All **good**")).toEqual([
      { content: "**✅ verifier finished** · check P1 · 2m 10s\nAll **good**", spaced: true },
    ]);
    const long = renderSubagentFinish("v", "d", undefined, "x".repeat(5000), 100);
    expect(long.at(-1)?.files?.[0]?.name).toBe("agent-report.md");
  });

  test("Agent results are left to the subagent finish block", () => {
    const r = new TranscriptRenderer();
    r.render({ type: "tool_call", id: "a", name: "Agent", input: { description: "d" } });
    expect(r.render({ type: "tool_result", toolUseId: "a", text: "Async agent launched", isError: false })).toEqual([]);
  });
});
