import { describe, expect, test } from "bun:test";
import type { SendPayload } from "../src/daemon/port.ts";
import { formatDuration, StatusLine, type StatusPort } from "../src/daemon/status.ts";

class Port implements StatusPort {
  log: string[] = [];
  private n = 0;
  async send(threadId: string, payload: SendPayload) {
    const messageId = `m${++this.n}`;
    this.log.push(`send ${threadId} ${messageId} ${payload.content}`);
    return { messageId };
  }
  async editMessage(threadId: string, messageId: string, content: string) {
    this.log.push(`edit ${threadId} ${messageId} ${content}`);
  }
  async deleteMessage(threadId: string, messageId: string) {
    this.log.push(`delete ${threadId} ${messageId}`);
  }
  async sendTyping(threadId: string) {
    this.log.push(`typing ${threadId}`);
  }
}

function setup(opts: { footerAfterMs?: number; staleAfterMs?: number } = {}) {
  let clock = 0;
  const port = new Port();
  const footers: string[] = [];
  let thread: string | undefined = "t1";
  const status = new StatusLine(port, () => thread, (_t, c) => footers.push(c), {
    tickMs: 60_000,
    now: () => clock,
    random: () => 0,
    ...opts,
  });
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Bun.sleep(0);
  };
  return {
    port,
    footers,
    status,
    flush,
    advance: (ms: number) => (clock += ms),
    setThread: (t: string | undefined) => (thread = t),
  };
}

describe("formatDuration", () => {
  test("formats seconds, minutes and hours", () => {
    expect(formatDuration(4_400)).toBe("4s");
    expect(formatDuration(83_000)).toBe("1m 23s");
    expect(formatDuration(3_725_000)).toBe("1h 2m");
  });
});

describe("StatusLine", () => {
  test("posts a status message with typing, then edits it in place", async () => {
    const h = setup();
    h.status.busy(undefined);
    await h.flush();
    expect(h.port.log).toEqual(["typing t1", "send t1 m1 -# ✻ Thinking… (0s)"]);
    h.advance(12_000);
    h.status.setDetail("Bash");
    await h.flush();
    expect(h.port.log.slice(2)).toEqual(["typing t1", "edit t1 m1 -# ✻ Thinking… (12s · Bash)"]);
  });

  test("reposts at the bottom once other messages bury it", async () => {
    const h = setup();
    h.status.busy(undefined);
    await h.flush();
    h.status.contentPosted("t1");
    h.status.setDetail(undefined);
    await h.flush();
    expect(h.port.log.slice(2)).toEqual(["typing t1", "delete t1 m1", "send t1 m2 -# ✻ Thinking… (0s)"]);
  });

  test("a long turn ends with a footer, a short one without, an interrupt is marked", async () => {
    const h = setup({ footerAfterMs: 30_000 });
    h.status.busy(undefined);
    await h.flush();
    h.status.idle(83_000);
    await h.flush();
    expect(h.port.log.at(-1)).toBe("delete t1 m1");
    expect(h.footers).toEqual(["-# ✻ Thought for 1m 23s"]);
    expect(h.status.active).toBe(false);

    h.status.busy(undefined);
    await h.flush();
    h.status.idle(2_000);
    await h.flush();
    expect(h.footers).toHaveLength(1);

    h.status.busy(undefined);
    await h.flush();
    h.status.idle(undefined, true);
    await h.flush();
    expect(h.footers.at(-1)).toBe("-# ✻ Interrupted");
  });

  test("idle without busy does nothing", async () => {
    const h = setup();
    h.status.idle(100_000);
    await h.flush();
    expect(h.port.log).toEqual([]);
    expect(h.footers).toEqual([]);
  });

  test("clears itself after a long silence", async () => {
    const h = setup({ staleAfterMs: 1000 });
    h.status.busy(undefined);
    await h.flush();
    h.advance(5000);
    h.status.setDetail(undefined);
    await h.flush();
    expect(h.status.active).toBe(false);
    expect(h.port.log.at(-1)).toBe("delete t1 m1");
  });

  test("does nothing while the session has no thread, and forget drops the message id", async () => {
    const h = setup();
    h.setThread(undefined);
    h.status.busy(undefined);
    await h.flush();
    expect(h.port.log).toEqual([]);
    h.setThread("t2");
    h.status.setDetail(undefined);
    await h.flush();
    expect(h.port.log).toEqual(["typing t2", "send t2 m1 -# ✻ Thinking… (0s)"]);
    h.status.forget();
    await h.status.stop();
    expect(h.port.log).toHaveLength(2);
  });

  test("keeps running while subagents work after the turn ends, then ends with a footer", async () => {
    const h = setup({ footerAfterMs: 0 });
    h.status.busy(undefined);
    await h.flush();
    h.status.setAgents(2);
    await h.flush();
    expect(h.port.log.at(-1)).toBe("edit t1 m1 -# ✻ Thinking… (0s · 2 agents running)");
    h.status.idle(5000);
    await h.flush();
    expect(h.status.active).toBe(true);
    expect(h.footers).toEqual([]);
    h.status.setAgents(0);
    await h.flush();
    expect(h.status.active).toBe(false);
    expect(h.footers).toHaveLength(1);
  });

  test("a background agent starting while idle turns the line on", async () => {
    const h = setup();
    h.status.setAgents(1);
    await h.flush();
    expect(h.port.log.at(-1)).toBe("send t1 m1 -# ✻ Thinking… (0s · 1 agent running)");
    h.status.setAgents(0);
    await h.flush();
    expect(h.status.active).toBe(false);
  });
});
