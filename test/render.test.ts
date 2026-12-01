import { describe, expect, test } from "bun:test";
import { chunkText, neutralizeMentions, renderEvent, threadTitle } from "../src/core/render.ts";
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

  test("summarises Bash calls as a code block", () => {
    const [out] = contents({ type: "tool_call", id: "t", name: "Bash", input: { command: "ls -la" } });
    expect(out).toBe("🔧 `Bash`\n```sh\nls -la\n```");
  });

  test("truncates long Bash commands", () => {
    const [out] = contents({ type: "tool_call", id: "t", name: "Bash", input: { command: "x".repeat(5000) } });
    expect(out?.length).toBeLessThan(1100);
    expect(out).toContain("…");
  });

  test("summarises common tools by their key field", () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["Read", { file_path: "/a/b.ts" }, "/a/b.ts"],
      ["Edit", { file_path: "/a/c.ts", old_string: "x" }, "/a/c.ts"],
      ["Write", { file_path: "/a/d.ts", content: "y" }, "/a/d.ts"],
      ["Grep", { pattern: "foo.*bar", path: "src" }, "foo.*bar"],
      ["Glob", { pattern: "**/*.ts" }, "**/*.ts"],
      ["WebFetch", { url: "https://example.com", prompt: "p" }, "https://example.com"],
      ["Task", { description: "find bugs", prompt: "long" }, "find bugs"],
      ["Agent", { description: "review", prompt: "long" }, "review"],
    ];
    for (const [name, input, summary] of cases) {
      expect(contents({ type: "tool_call", id: "t", name, input })).toEqual([`🔧 \`${name}\` \`${summary}\``]);
    }
  });

  test("falls back to truncated compact JSON for other tools", () => {
    const [small] = contents({ type: "tool_call", id: "t", name: "Other", input: { a: 1 } });
    expect(small).toBe('🔧 `Other` `{"a":1}`');
    const [big] = contents({ type: "tool_call", id: "t", name: "Other", input: { a: "z".repeat(1000) } });
    expect(big?.length).toBeLessThan(330);
    expect(big?.endsWith("…`")).toBe(true);
    expect(contents({ type: "tool_call", id: "t", name: "Other", input: {} })).toEqual(["🔧 `Other`"]);
  });

  test("renders tool results in a code block with an error marker", () => {
    expect(contents({ type: "tool_result", toolUseId: "t", text: "ok", isError: false })).toEqual([
      "↳ result\n```\nok\n```",
    ]);
    expect(contents({ type: "tool_result", toolUseId: "t", text: "boom", isError: true })).toEqual([
      "↳ ❌ result\n```\nboom\n```",
    ]);
  });

  test("renders empty tool results compactly", () => {
    expect(renderEvent({ type: "tool_result", toolUseId: "t", text: "  \n", isError: false })).toEqual([
      { content: "↳ (no output)" },
    ]);
    expect(contents({ type: "tool_result", toolUseId: "t", text: "", isError: true })).toEqual(["↳ ❌ (no output)"]);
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
