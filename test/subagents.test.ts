import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TranscriptEvent } from "../src/core/transcript.ts";
import { subagentDir, SubagentWatcher, type Subagent } from "../src/daemon/subagents.ts";

let dir: string;
let watcher: SubagentWatcher | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "subagents-"));
});
afterEach(() => {
  watcher?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const line = (o: Record<string, unknown>) => JSON.stringify({ isSidechain: true, ...o }) + "\n";
const toolUse = (name: string, input: unknown, ts: string) =>
  line({ type: "assistant", timestamp: ts, message: { role: "assistant", content: [{ type: "tool_use", id: `t-${name}`, name, input }] } });
const text = (t: string, ts: string) =>
  line({ type: "assistant", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: t }] } });
const meta = (id: string, finished: boolean, description = "review the diff") =>
  writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: "harness:harness-verifier", description, finished }));

async function waitFor(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await Bun.sleep(10);
  }
}

function start() {
  const events: [string, TranscriptEvent][] = [];
  const finished: Subagent[] = [];
  const counts: number[] = [];
  watcher = new SubagentWatcher(
    dir,
    {
      onEvent: (a, e) => events.push([a.agentId, e]),
      onFinish: (a) => finished.push(a),
      onCountChange: (n) => counts.push(n),
    },
    { pollIntervalMs: 20 },
  );
  return { events, finished, counts, ready: watcher.start() };
}

describe("subagentDir", () => {
  test("is <transcript dir>/<session>/subagents", () => {
    expect(subagentDir("/p/proj/abc.jsonl", "abc")).toBe("/p/proj/abc/subagents");
  });
});

describe("SubagentWatcher", () => {
  test("ignores finished history, follows a new agent and reports its handback on finish", async () => {
    writeFileSync(join(dir, "agent-old.jsonl"), toolUse("Read", { file_path: "/x" }, "2026-01-01T00:00:00Z"));
    meta("old", true);
    const h = start();
    await h.ready;

    meta("new", false);
    writeFileSync(join(dir, "agent-new.jsonl"), toolUse("Bash", { command: "ls" }, "2026-01-01T00:00:00Z"));
    await waitFor(() => h.events.length === 1);
    expect(h.events[0]).toMatchObject(["new", { type: "tool_call", name: "Bash" }]);
    expect(h.counts).toEqual([1]);

    appendFileSync(join(dir, "agent-new.jsonl"), text("thinking aloud", "2026-01-01T00:01:00Z"));
    appendFileSync(join(dir, "agent-new.jsonl"), toolUse("SubagentHandback", { message: "**PASS**" }, "2026-01-01T00:02:05Z"));
    meta("new", true);
    await waitFor(() => h.finished.length === 1);
    expect(h.finished[0]).toMatchObject({
      agentId: "new",
      agentType: "harness-verifier",
      description: "review the diff",
      report: "**PASS**",
      firstAt: Date.parse("2026-01-01T00:00:00Z"),
      lastAt: Date.parse("2026-01-01T00:02:05Z"),
    });
    expect(h.counts).toEqual([1, 0]);
    expect(h.events.some(([id]) => id === "old")).toBe(false);
  });

  test("falls back to the last text when there is no handback, and follows unfinished history from the end", async () => {
    writeFileSync(join(dir, "agent-run.jsonl"), toolUse("Read", { file_path: "/before" }, "2026-01-01T00:00:00Z"));
    meta("run", false);
    const h = start();
    await h.ready;
    expect(h.counts).toEqual([1]);
    appendFileSync(join(dir, "agent-run.jsonl"), text("final words", "2026-01-01T00:00:10Z"));
    meta("run", true);
    await waitFor(() => h.finished.length === 1);
    expect(h.finished[0]?.report).toBe("final words");
    expect(h.events.some(([, e]) => e.type === "tool_call")).toBe(false);
  });

  test("a missing directory is fine", async () => {
    rmSync(dir, { recursive: true, force: true });
    const h = start();
    await h.ready;
    await Bun.sleep(60);
    expect(h.counts).toEqual([]);
    mkdirSync(dir);
  });
});
