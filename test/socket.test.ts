import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "bun";
import { startSocketServer, type SocketHandlers, type SocketServer } from "../src/daemon/socket.ts";
import { encode, LineDecoder, type Message } from "../src/shared/protocol.ts";

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await Bun.sleep(5);
  }
}

let dir: string;
let sockPath: string;
let servers: SocketServer[];
let clients: Socket<undefined>[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cdb-"));
  sockPath = join(dir, "state", "b.sock");
  servers = [];
  clients = [];
});

afterEach(() => {
  for (const c of clients) c.end();
  for (const s of servers) s.stop();
  rmSync(dir, { recursive: true, force: true });
});

function recorder() {
  const opened: string[] = [];
  const closed: string[] = [];
  const messages: { connId: string; msg: Message }[] = [];
  const errors: string[] = [];
  const handlers: SocketHandlers = {
    onOpen: (id) => opened.push(id),
    onMessage: (connId, msg) => messages.push({ connId, msg }),
    onClose: (id) => closed.push(id),
    onError: (_id, error) => errors.push(error),
  };
  return { handlers, opened, closed, messages, errors };
}

async function start(handlers: SocketHandlers, path = sockPath) {
  const server = await startSocketServer(path, handlers);
  servers.push(server);
  return server;
}

async function connect(path = sockPath) {
  const received: Message[] = [];
  const decoder = new LineDecoder();
  let closed = false;
  const socket = await Bun.connect({
    unix: path,
    socket: {
      data(_s, chunk) {
        received.push(...decoder.push(chunk));
      },
      close() {
        closed = true;
      },
    },
  });
  clients.push(socket);
  return { socket, received, isClosed: () => closed };
}

const hello: Message = { type: "channel_hello", claude_pid: 42 };
const reply: Message = { type: "reply", text: "hi there" };

describe("startSocketServer", () => {
  test("creates the state dir 0700 and socket 0600", async () => {
    await start(recorder().handlers);
    expect(statSync(join(dir, "state")).mode & 0o777).toBe(0o700);
    expect(lstatSync(sockPath).isSocket()).toBe(true);
    expect(statSync(sockPath).mode & 0o777).toBe(0o600);
  });

  test("decodes split chunks and multiple lines, and replies via send", async () => {
    const r = recorder();
    const server = await start(r.handlers);
    const client = await connect();
    await waitFor(() => r.opened.length === 1);

    const line = encode(hello);
    client.socket.write(line.slice(0, 7));
    await Bun.sleep(10);
    client.socket.write(line.slice(7) + encode(reply));
    await waitFor(() => r.messages.length === 2);

    const connId = r.opened[0]!;
    expect(r.messages).toEqual([
      { connId, msg: hello },
      { connId, msg: reply },
    ]);

    const verdict: Message = { type: "permission_verdict", request_id: "abcde", behavior: "allow" };
    expect(server.send(connId, verdict)).toBe(true);
    await waitFor(() => client.received.length === 1);
    expect(client.received[0]).toEqual(verdict);
  });

  test("large bursts of sends arrive complete and in order", async () => {
    const r = recorder();
    const server = await start(r.handlers);
    const client = await connect();
    await waitFor(() => r.opened.length === 1);
    const connId = r.opened[0]!;
    const big = "y".repeat(64 * 1024);
    for (let i = 0; i < 200; i++) {
      expect(server.send(connId, { type: "inbound", content: big, meta: { n: String(i) } })).toBe(true);
    }
    await waitFor(() => client.received.length === 200, 5000);
    expect(client.received.map((m) => (m.type === "inbound" ? m.meta.n : null))).toEqual(
      Array.from({ length: 200 }, (_, i) => String(i)),
    );
  });

  test("gives each connection a unique id", async () => {
    const r = recorder();
    await start(r.handlers);
    await connect();
    await connect();
    await waitFor(() => r.opened.length === 2);
    expect(new Set(r.opened).size).toBe(2);
  });

  test("a malformed line keeps the connection open", async () => {
    const r = recorder();
    await start(r.handlers);
    const client = await connect();
    client.socket.write("{not json\n" + encode(hello));
    await waitFor(() => r.messages.length === 1);
    expect(r.errors.length).toBe(1);
    expect(r.closed).toEqual([]);
    expect(client.isClosed()).toBe(false);
  });

  test("handler exceptions are caught", async () => {
    const r = recorder();
    let calls = 0;
    await start({
      ...r.handlers,
      onMessage: () => {
        calls++;
        throw new Error("boom");
      },
    });
    const client = await connect();
    client.socket.write(encode(hello) + encode(reply));
    await waitFor(() => calls === 2);
    expect(client.isClosed()).toBe(false);
  });

  test("onClose fires and send returns false after the client leaves", async () => {
    const r = recorder();
    const server = await start(r.handlers);
    const client = await connect();
    await waitFor(() => r.opened.length === 1);
    client.socket.end();
    await waitFor(() => r.closed.length === 1);
    expect(r.closed).toEqual(r.opened);
    expect(server.send(r.opened[0]!, reply)).toBe(false);
  });

  test("close(connId) disconnects the client", async () => {
    const r = recorder();
    const server = await start(r.handlers);
    const client = await connect();
    await waitFor(() => r.opened.length === 1);
    server.close(r.opened[0]!);
    await waitFor(() => client.isClosed() && r.closed.length === 1);
  });

  test("drops a connection whose unterminated input exceeds the cap", async () => {
    const r = recorder();
    servers.push(await startSocketServer(sockPath, r.handlers, { maxLineBytes: 1024 }));
    const client = await connect();
    client.socket.write("x".repeat(2048));
    await waitFor(() => client.isClosed() && r.closed.length === 1);
    expect(r.messages).toEqual([]);
  });

  test("replaces a stale socket file", async () => {
    await start(recorder().handlers);
    servers.pop()!.stop();
    const stale = Bun.listen({ unix: sockPath, socket: { data() {} } });
    stale.stop(true);
    expect(lstatSync(sockPath).isSocket()).toBe(true);

    const r = recorder();
    await start(r.handlers);
    await connect();
    await waitFor(() => r.opened.length === 1);
  });

  test("a second server on a live socket throws", async () => {
    await start(recorder().handlers);
    await expect(startSocketServer(sockPath, recorder().handlers)).rejects.toThrow(/daemon already running/);
    const r = recorder();
    servers[0]!.stop();
    servers = [];
    await start(r.handlers);
  });

  test("refuses to replace a non-socket file", async () => {
    await start(recorder().handlers);
    servers[0]!.stop();
    servers = [];
    await Bun.write(sockPath, "not a socket");
    await expect(startSocketServer(sockPath, recorder().handlers)).rejects.toThrow(/non-socket/);
  });

  test("stop unlinks the socket file", async () => {
    const server = await startSocketServer(sockPath, recorder().handlers);
    expect(existsSync(sockPath)).toBe(true);
    server.stop();
    expect(existsSync(sockPath)).toBe(false);
  });
});
