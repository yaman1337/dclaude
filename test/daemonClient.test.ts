import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "bun";
import { DaemonClient } from "../src/channel/daemonClient.ts";
import { encode, LineDecoder, type DaemonToChannel, type Message } from "../src/shared/protocol.ts";

interface FakeDaemon {
  received: Message[];
  sockets: Set<Socket<undefined>>;
  stop: () => void;
}

function listen(path: string): FakeDaemon {
  const received: Message[] = [];
  const sockets = new Set<Socket<undefined>>();
  const decoders = new Map<Socket<undefined>, LineDecoder>();
  const server = Bun.listen<undefined>({
    unix: path,
    socket: {
      open: (s) => {
        sockets.add(s);
        decoders.set(s, new LineDecoder());
      },
      data: (s, data) => {
        received.push(...(decoders.get(s)?.push(data) ?? []));
      },
      close: (s) => {
        sockets.delete(s);
      },
    },
  });
  return {
    received,
    sockets,
    stop: () => {
      for (const s of sockets) s.end();
      server.stop(true);
      rmSync(path, { force: true });
    },
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(5);
  }
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function setup(opts: { maxBuffer?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dcb-client-"));
  const path = join(dir, "bridge.sock");
  const inbound: DaemonToChannel[] = [];
  const logs: string[] = [];
  let daemon: FakeDaemon | null = null;
  const start = () => (daemon = listen(path));
  let client: DaemonClient | null = null;
  const connect = () =>
    (client = new DaemonClient(path, {
      claudePid: 4242,
      onMessage: (m) => inbound.push(m),
      log: (m) => logs.push(m),
      initialBackoffMs: 5,
      maxBackoffMs: 20,
      ...opts,
    }));
  cleanups.push(() => {
    client?.close();
    daemon?.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { path, inbound, logs, start, connect };
}

describe("DaemonClient", () => {
  test("sends channel_hello on connect", async () => {
    const h = setup();
    const daemon = h.start();
    const client = h.connect();
    await waitFor(() => daemon.received.length >= 1);
    expect(client.isConnected).toBe(true);
    expect(daemon.received).toEqual([{ type: "channel_hello", claude_pid: 4242 }]);
  });

  test("delivers inbound daemon messages to onMessage", async () => {
    const h = setup();
    const daemon = h.start();
    h.connect();
    await waitFor(() => daemon.sockets.size === 1);
    const [socket] = [...daemon.sockets];
    socket!.write(encode({ type: "inbound", content: "hi", meta: { user: "u1" } }));
    socket!.write(encode({ type: "permission_verdict", request_id: "abcde", behavior: "allow" }));
    await waitFor(() => h.inbound.length === 2);
    expect(h.inbound).toEqual([
      { type: "inbound", content: "hi", meta: { user: "u1" } },
      { type: "permission_verdict", request_id: "abcde", behavior: "allow" },
    ]);
  });

  test("reconnects after the daemon restarts, re-sends hello and flushes the buffer in order", async () => {
    const h = setup();
    const first = h.start();
    const client = h.connect();
    await waitFor(() => first.received.length === 1);

    first.stop();
    await waitFor(() => !client.isConnected);
    expect(client.send({ type: "reply", text: "one" })).toBe(true);
    expect(client.send({ type: "reply", text: "two" })).toBe(true);
    await Bun.sleep(50);

    const second = h.start();
    await waitFor(() => second.received.length >= 3);
    expect(client.isConnected).toBe(true);
    expect(second.received).toEqual([
      { type: "channel_hello", claude_pid: 4242 },
      { type: "reply", text: "one" },
      { type: "reply", text: "two" },
    ]);
  });

  test("buffers at most maxBuffer messages, dropping the oldest", async () => {
    const h = setup({ maxBuffer: 2 });
    const client = h.connect();
    expect(client.isConnected).toBe(false);
    for (const text of ["a", "b", "c"]) client.send({ type: "reply", text });
    expect(h.logs.some((l) => l.includes("dropped oldest"))).toBe(true);

    const daemon = h.start();
    await waitFor(() => daemon.received.length >= 3);
    expect(daemon.received).toEqual([
      { type: "channel_hello", claude_pid: 4242 },
      { type: "reply", text: "b" },
      { type: "reply", text: "c" },
    ]);
  });

  test("send returns false after close", () => {
    const h = setup();
    const client = h.connect();
    client.close();
    expect(client.send({ type: "reply", text: "x" })).toBe(false);
  });
});
