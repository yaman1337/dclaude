import { describe, expect, test } from "bun:test";
import { SendQueue, type Payload, type SendQueueOptions } from "../src/daemon/sendQueue.ts";

interface Sent {
  threadId: string;
  payload: Payload;
  at: number;
}

function harness(opts: SendQueueOptions = {}, fail?: (call: number, sent: Sent) => unknown) {
  let clock = 0;
  let calls = 0;
  const sent: Sent[] = [];
  const sleeps: number[] = [];
  const drops: { threadId: string; payload: Payload; attempts: number }[] = [];
  const queue = new SendQueue(
    async (threadId, payload) => {
      const entry = { threadId, payload, at: clock };
      calls++;
      const error = fail?.(calls, entry);
      if (error !== undefined) throw error;
      sent.push(entry);
    },
    {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      onDrop: (threadId, payload, _error, attempts) => drops.push({ threadId, payload, attempts }),
      ...opts,
    },
  );
  return { queue, sent, sleeps, drops, calls: () => calls };
}

describe("SendQueue", () => {
  test("coalesces consecutive text payloads with newline", async () => {
    const h = harness();
    h.queue.enqueue("t1", { content: "a" });
    h.queue.enqueue("t1", { content: "b" });
    h.queue.enqueue("t1", { content: "c" });
    await h.queue.idle();
    expect(h.sent.map((s) => s.payload)).toEqual([{ content: "a\nb\nc" }]);
  });

  test("separates spaced payloads with a blank line when coalescing", async () => {
    const h = harness();
    h.queue.enqueue("t1", { content: "a" });
    h.queue.enqueue("t1", { content: "b", spaced: true });
    h.queue.enqueue("t1", { content: "c" });
    await h.queue.idle();
    expect(h.sent.map((s) => s.payload.content)).toEqual(["a\n\nb\nc"]);
  });

  test("never exceeds 2000 chars when coalescing", async () => {
    const h = harness();
    h.queue.enqueue("t1", { content: "x".repeat(1500) });
    h.queue.enqueue("t1", { content: "y".repeat(499) });
    h.queue.enqueue("t1", { content: "z" });
    await h.queue.idle();
    expect(h.sent.map((s) => s.payload.content?.length)).toEqual([2000, 1]);
  });

  test("payloads with files or components are not merged and keep order", async () => {
    const h = harness();
    const file = { content: "f", files: [{ name: "a.txt", data: "hi" }] };
    const comp = { content: "c", components: [{ type: 1 }] };
    h.queue.enqueue("t1", { content: "a" });
    h.queue.enqueue("t1", file);
    h.queue.enqueue("t1", { content: "b" });
    h.queue.enqueue("t1", comp);
    h.queue.enqueue("t1", { content: "d" });
    await h.queue.idle();
    expect(h.sent.map((s) => s.payload)).toEqual([{ content: "a" }, file, { content: "b" }, comp, { content: "d" }]);
  });

  test("throttles to the configured rate per thread", async () => {
    const h = harness({ maxPerWindow: 2, windowMs: 1000 });
    for (let i = 0; i < 5; i++) h.queue.enqueue("t1", { content: `m${i}`, components: [] });
    await h.queue.idle();
    expect(h.sent.map((s) => s.at)).toEqual([0, 0, 1000, 1000, 2000]);
  });

  test("defaults to 4 sends per 5000ms", async () => {
    const h = harness();
    for (let i = 0; i < 5; i++) h.queue.enqueue("t1", { files: [{ name: `${i}`, data: new Uint8Array([i]) }] });
    await h.queue.idle();
    expect(h.sent.map((s) => s.at)).toEqual([0, 0, 0, 0, 5000]);
  });

  test("threads are independent and ordered within each thread", async () => {
    const h = harness({ maxPerWindow: 1, windowMs: 1000 });
    h.queue.enqueue("t1", { content: "1a", components: [] });
    h.queue.enqueue("t2", { content: "2a", components: [] });
    h.queue.enqueue("t1", { content: "1b", components: [] });
    h.queue.enqueue("t2", { content: "2b", components: [] });
    await h.queue.idle();
    const t1 = h.sent.filter((s) => s.threadId === "t1").map((s) => s.payload.content);
    const t2 = h.sent.filter((s) => s.threadId === "t2").map((s) => s.payload.content);
    expect(t1).toEqual(["1a", "1b"]);
    expect(t2).toEqual(["2a", "2b"]);
    expect(h.sent.filter((s) => s.at === 0).map((s) => s.threadId).sort()).toEqual(["t1", "t2"]);
  });

  test("retries honouring retryAfter then succeeds", async () => {
    const h = harness({}, (call) => (call === 1 ? Object.assign(new Error("429"), { retryAfter: 750 }) : undefined));
    h.queue.enqueue("t1", { content: "hello" });
    await h.queue.idle();
    expect(h.sleeps).toEqual([750]);
    expect(h.sent).toEqual([{ threadId: "t1", payload: { content: "hello" }, at: 750 }]);
    expect(h.drops).toEqual([]);
  });

  test("uses exponential backoff without retryAfter", async () => {
    const h = harness({ retryBaseMs: 100, maxAttempts: 4 }, (call) => (call <= 3 ? new Error("boom") : undefined));
    h.queue.enqueue("t1", { content: "x" });
    await h.queue.idle();
    expect(h.sleeps).toEqual([100, 200, 400]);
    expect(h.sent).toHaveLength(1);
  });

  test("drops after max attempts and keeps draining the queue", async () => {
    const h = harness({ retryBaseMs: 10 }, (_call, entry) =>
      entry.payload.content === "bad" ? new Error("nope") : undefined,
    );
    h.queue.enqueue("t1", { content: "bad", components: [] });
    h.queue.enqueue("t1", { content: "good" });
    await h.queue.idle();
    expect(h.drops).toEqual([{ threadId: "t1", payload: { content: "bad", components: [] }, attempts: 3 }]);
    expect(h.sent.map((s) => s.payload)).toEqual([{ content: "good" }]);
    expect(h.calls()).toBe(4);
  });

  test("idle resolves immediately when nothing is queued", async () => {
    const h = harness();
    await h.queue.idle();
    expect(h.sent).toEqual([]);
  });

  test("stop discards pending payloads and ignores new ones", async () => {
    const h = harness({ maxPerWindow: 1, windowMs: 1000 });
    h.queue.enqueue("t1", { content: "a", components: [] });
    h.queue.enqueue("t1", { content: "b", components: [] });
    await h.queue.stop();
    h.queue.enqueue("t1", { content: "c" });
    await h.queue.idle();
    expect(h.sent).toEqual([]);
  });

  test("default sleep uses real timers", async () => {
    const sent: Payload[] = [];
    const queue = new SendQueue(
      async (_t, p) => {
        if (sent.length === 0 && !("retried" in p)) {
          Object.assign(p, { retried: true });
          throw Object.assign(new Error("429"), { retryAfter: 5 });
        }
        sent.push(p);
      },
      { onDrop: () => {} },
    );
    queue.enqueue("t1", { content: "real" });
    await queue.idle();
    expect(sent.map((p) => p.content)).toEqual(["real"]);
  });
});
