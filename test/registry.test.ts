import { describe, expect, test } from "bun:test";
import { Registry, type HookHello } from "../src/core/registry.ts";

function hook(sessionId: string, claudePid: number): HookHello {
  return { sessionId, transcriptPath: `/t/${sessionId}.jsonl`, cwd: `/w/${claudePid}`, claudePid };
}

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("join", () => {
  test("hook then channel joins once", () => {
    const r = new Registry();
    expect(r.registerHook(hook("s1", 100))).toBeUndefined();
    const event = r.channelHello("c1", 100);
    expect(event?.kind).toBe("join");
    expect(event?.session).toEqual({
      sessionId: "s1",
      transcriptPath: "/t/s1.jsonl",
      cwd: "/w/100",
      claudePid: 100,
      channelConnId: "c1",
    });
    expect(r.list()).toHaveLength(1);
  });

  test("channel then hook joins once", () => {
    const r = new Registry();
    expect(r.channelHello("c1", 100)).toBeUndefined();
    const event = r.registerHook(hook("s1", 100));
    expect(event?.kind).toBe("join");
    expect(event?.session.channelConnId).toBe("c1");
    expect(r.list()).toHaveLength(1);
  });

  test("repeated halves do not produce a second join", () => {
    const r = new Registry();
    r.registerHook(hook("s1", 100));
    r.channelHello("c1", 100);
    expect(r.registerHook(hook("s1", 100))).toBeUndefined();
    expect(r.channelHello("c1", 100)).toBeUndefined();
    expect(r.list()).toHaveLength(1);
  });

  test("concurrent sessions with different pids never cross", () => {
    const r = new Registry();
    r.registerHook(hook("a", 1));
    r.channelHello("cb", 2);
    r.registerHook(hook("b", 2));
    r.channelHello("ca", 1);
    expect(r.getBySession("a")?.channelConnId).toBe("ca");
    expect(r.getBySession("b")?.channelConnId).toBe("cb");
    expect(r.getByConn("ca")?.sessionId).toBe("a");
    expect(r.getByConn("cb")?.sessionId).toBe("b");
  });

  test("new session_id on a joined pid rebinds", () => {
    const r = new Registry();
    r.registerHook(hook("s1", 100));
    r.channelHello("c1", 100);
    r.setThread("s1", "t1");
    const event = r.registerHook(hook("s2", 100));
    expect(event?.kind).toBe("rebind");
    expect(event?.previousSessionId).toBe("s1");
    expect(event?.session.sessionId).toBe("s2");
    expect(event?.session.channelConnId).toBe("c1");
    expect(r.getBySession("s1")).toBeUndefined();
    expect(r.getByThread("t1")).toBeUndefined();
    expect(r.getByConn("c1")?.sessionId).toBe("s2");
    expect(r.list()).toHaveLength(1);
  });
});

describe("removal", () => {
  test("removeBySession keeps the channel half for the next SessionStart", () => {
    const r = new Registry();
    r.registerHook(hook("s1", 100));
    r.channelHello("c1", 100);
    expect(r.removeBySession("s1")?.sessionId).toBe("s1");
    expect(r.getByConn("c1")).toBeUndefined();
    const event = r.registerHook(hook("s2", 100));
    expect(event?.kind).toBe("join");
    expect(event?.session.channelConnId).toBe("c1");
  });

  test("removeByConn keeps the hook half for a reconnecting channel", () => {
    const r = new Registry();
    r.registerHook(hook("s1", 100));
    r.channelHello("c1", 100);
    r.setThread("s1", "t1");
    expect(r.removeByConn("c1")?.sessionId).toBe("s1");
    expect(r.getBySession("s1")).toBeUndefined();
    expect(r.getByThread("t1")).toBeUndefined();
    const event = r.channelHello("c2", 100);
    expect(event?.kind).toBe("join");
    expect(event?.session.sessionId).toBe("s1");
    expect(r.getPersistedThread("s1")).toBe("t1");
  });

  test("removing unknown ids is a no-op", () => {
    const r = new Registry();
    expect(r.removeBySession("x")).toBeUndefined();
    expect(r.removeByConn("x")).toBeUndefined();
  });
});

describe("threads", () => {
  test("setThread enables lookup by threadId", () => {
    const r = new Registry();
    r.registerHook(hook("s1", 100));
    r.channelHello("c1", 100);
    expect(r.setThread("s1", "t1")).toBe(true);
    expect(r.getByThread("t1")?.sessionId).toBe("s1");
    expect(r.getBySession("s1")?.threadId).toBe("t1");
    expect(r.setThread("missing", "t2")).toBe(false);
  });

  test("toJSON/fromJSON round-trip thread bindings", () => {
    const r = new Registry();
    r.registerHook(hook("s1", 100));
    r.channelHello("c1", 100);
    r.setThread("s1", "t1");
    const snapshot = JSON.parse(JSON.stringify(r));
    expect(snapshot).toEqual({ threads: { s1: "t1" }, hooks: [hook("s1", 100)] });
    const restored = Registry.fromJSON(snapshot);
    expect(restored.getPersistedThread("s1")).toBe("t1");
    expect(restored.getPersistedThread("s2")).toBeUndefined();
    expect(restored.list()).toHaveLength(0);
    expect(restored.toJSON()).toEqual(snapshot);
  });
});

describe("restore", () => {
  test("loads the legacy threads-only shape", () => {
    const r = Registry.fromJSON({ threads: { s1: "t1" } });
    expect(r.getPersistedThread("s1")).toBe("t1");
    expect(r.channelHello("c1", 100)).toBeUndefined();
    expect(r.toJSON()).toEqual({ threads: { s1: "t1" }, hooks: [] });
  });

  test("persists hook halves with their offset and rejoins on channel hello alone", () => {
    const r = new Registry();
    r.registerHook(hook("s1", 100));
    r.channelHello("c1", 100);
    r.setThread("s1", "t1");
    r.setOffset("s1", 42);
    const snapshot = JSON.parse(JSON.stringify(r));
    expect(snapshot.hooks).toEqual([{ ...hook("s1", 100), offset: 42 }]);

    const restored = Registry.fromJSON(snapshot);
    expect(restored.getOffset("s1")).toBe(42);
    const event = restored.channelHello("c2", 100);
    expect(event).toMatchObject({ kind: "join", restored: true, session: { sessionId: "s1", channelConnId: "c2" } });
    restored.removeByConn("c2");
    expect(restored.channelHello("c3", 100)?.restored).toBeUndefined();
  });

  test("a fresh SessionStart clears the restored flag", () => {
    const r = Registry.fromJSON({ threads: {}, hooks: [hook("s1", 100)] });
    r.registerHook(hook("s1", 100));
    expect(r.channelHello("c1", 100)?.restored).toBeUndefined();
  });

  test("pruneHooks drops dead pids but keeps their thread bindings", () => {
    const r = Registry.fromJSON({
      threads: { s1: "t1", s2: "t2" },
      hooks: [{ ...hook("s1", 100), offset: 5 }, { ...hook("s2", 200), offset: 7 }],
    });
    const pruned = r.pruneHooks((pid) => pid === 200);
    expect(pruned).toEqual([hook("s1", 100)]);
    expect(r.getOffset("s1")).toBeUndefined();
    expect(r.getOffset("s2")).toBe(7);
    expect(r.getPersistedThread("s1")).toBe("t1");
    expect(r.channelHello("c1", 100)).toBeUndefined();
    expect(r.channelHello("c2", 200)?.session.sessionId).toBe("s2");
  });

  test("malformed hook entries are ignored", () => {
    const snapshot = { threads: {}, hooks: [{ sessionId: "s1" }, { ...hook("s2", 200), offset: -1 }, null] };
    const r = Registry.fromJSON(snapshot as never);
    expect(r.toJSON().hooks).toEqual([]);
  });

  test("offsets need a hook half and go away with the session", () => {
    const r = new Registry();
    r.setOffset("s1", 10);
    expect(r.getOffset("s1")).toBeUndefined();
    r.registerHook(hook("s1", 100));
    r.setOffset("s1", 10);
    expect(r.getOffset("s1")).toBe(10);
    r.removeBySession("s1");
    expect(r.getOffset("s1")).toBeUndefined();
    expect(r.toJSON().hooks).toEqual([]);
    r.setOffset("s1", 20);
    expect(r.getOffset("s1")).toBeUndefined();
  });

  test("a new session on the same pid drops the old offset", () => {
    const r = new Registry();
    r.registerHook(hook("s1", 100));
    r.setOffset("s1", 10);
    r.registerHook(hook("s2", 100));
    expect(r.getOffset("s1")).toBeUndefined();
    expect(r.toJSON().hooks).toEqual([hook("s2", 100)]);
  });
});

describe("echo suppression", () => {
  test("matches normalized text exactly once", () => {
    const r = new Registry();
    r.markInjected("s1", "  hello \n  world ");
    expect(r.consumeEcho("s1", "hello world")).toBe(true);
    expect(r.consumeEcho("s1", "hello world")).toBe(false);
  });

  test("is scoped per session and per injection", () => {
    const r = new Registry();
    r.markInjected("s1", "hi");
    r.markInjected("s1", "hi");
    expect(r.consumeEcho("s2", "hi")).toBe(false);
    expect(r.consumeEcho("s1", "hi")).toBe(true);
    expect(r.consumeEcho("s1", "hi")).toBe(true);
    expect(r.consumeEcho("s1", "hi")).toBe(false);
    expect(r.consumeEcho("s1", "other")).toBe(false);
  });

  test("expires after the TTL", () => {
    const c = clock();
    const r = new Registry({ now: c.now, echoTtlMs: 1_000 });
    r.markInjected("s1", "late");
    r.markInjected("s1", "soon");
    c.advance(999);
    expect(r.consumeEcho("s1", "soon")).toBe(true);
    c.advance(1);
    expect(r.consumeEcho("s1", "late")).toBe(false);
  });

  test("forgetThread unbinds a deleted thread from live and persisted sessions", () => {
    const r = new Registry();
    r.registerHook({ sessionId: "s1", transcriptPath: "/t", cwd: "/c", claudePid: 10 });
    r.channelHello("c1", 10);
    r.setThread("s1", "th1");
    expect(r.forgetThread("th1")).toEqual(["s1"]);
    expect(r.getByThread("th1")).toBeUndefined();
    expect(r.getPersistedThread("s1")).toBeUndefined();
    expect(r.getBySession("s1")?.threadId).toBeUndefined();
    expect(r.forgetThread("th1")).toEqual([]);
  });
});
