import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Socket, UnixSocketListener } from "bun";
import { encode, LineDecoder, type Message } from "../shared/protocol.ts";

export interface SocketHandlers {
  onOpen?: (connId: string) => void;
  onMessage: (connId: string, msg: Message) => void;
  onClose: (connId: string) => void;
  onError?: (connId: string, error: string) => void;
}

export interface SocketServer {
  send(connId: string, msg: Message): boolean;
  close(connId: string): void;
  stop(): void;
}

export interface SocketServerOptions {
  maxLineBytes?: number;
}

const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;

interface Conn {
  id: string;
  decoder: LineDecoder;
  pendingInput: number;
  pendingWrites: Uint8Array[];
  dropped: boolean;
}

const utf8 = new TextEncoder();

async function isLive(socketPath: string): Promise<boolean> {
  try {
    const probe = await Bun.connect({ unix: socketPath, socket: { data() {} } });
    probe.end();
    return true;
  } catch {
    return false;
  }
}

async function clearStaleSocket(socketPath: string): Promise<void> {
  let stat;
  try {
    stat = lstatSync(socketPath);
  } catch {
    return;
  }
  if (!stat.isSocket()) {
    throw new Error(`refusing to replace non-socket file at ${socketPath}`);
  }
  if (await isLive(socketPath)) {
    throw new Error(`daemon already running: ${socketPath} is accepting connections`);
  }
  rmSync(socketPath, { force: true });
}

export async function startSocketServer(
  socketPath: string,
  handlers: SocketHandlers,
  opts: SocketServerOptions = {},
): Promise<SocketServer> {
  const maxLineBytes = opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const dir = dirname(socketPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  await clearStaleSocket(socketPath);

  const conns = new Map<string, Socket<Conn>>();
  let nextId = 0;

  const safely = (fn: () => void): void => {
    try {
      fn();
    } catch {
      // a throwing handler must not take down the connection or the daemon
    }
  };

  const dispatch = (conn: Conn, messages: Message[]): void => {
    for (const msg of messages) safely(() => handlers.onMessage(conn.id, msg));
  };

  const flush = (socket: Socket<Conn>): void => {
    const queue = socket.data.pendingWrites;
    while (queue.length > 0) {
      const head = queue[0]!;
      const written = socket.write(head);
      if (written < head.byteLength) {
        queue[0] = head.subarray(Math.max(written, 0));
        return;
      }
      queue.shift();
    }
  };

  const listener: UnixSocketListener<Conn> = Bun.listen<Conn>({
    unix: socketPath,
    socket: {
      open(socket) {
        const id = `conn-${++nextId}`;
        socket.data = {
          id,
          decoder: new LineDecoder({
            onError: (error) => safely(() => handlers.onError?.(id, error)),
          }),
          pendingInput: 0,
          pendingWrites: [],
          dropped: false,
        };
        conns.set(id, socket);
        safely(() => handlers.onOpen?.(id));
      },
      data(socket, chunk) {
        const conn = socket.data;
        if (conn.dropped) return;
        const lastNewline = chunk.lastIndexOf(NEWLINE);
        conn.pendingInput =
          lastNewline === -1 ? conn.pendingInput + chunk.byteLength : chunk.byteLength - lastNewline - 1;
        if (conn.pendingInput > maxLineBytes) {
          conn.dropped = true;
          safely(() => handlers.onError?.(conn.id, `line exceeds ${maxLineBytes} bytes`));
          socket.end();
          return;
        }
        dispatch(conn, conn.decoder.push(chunk));
      },
      drain(socket) {
        flush(socket);
      },
      close(socket) {
        const conn = socket.data;
        if (!conns.delete(conn.id)) return;
        if (!conn.dropped) dispatch(conn, conn.decoder.end());
        safely(() => handlers.onClose(conn.id));
      },
      error(socket, err) {
        safely(() => handlers.onError?.(socket.data.id, err.message));
      },
    },
  });

  try {
    chmodSync(socketPath, 0o600);
  } catch {
    // best effort; the 0700 parent dir is the real access boundary
  }

  return {
    send(connId, msg) {
      const socket = conns.get(connId);
      if (!socket || socket.data.dropped) return false;
      socket.data.pendingWrites.push(utf8.encode(encode(msg)));
      flush(socket);
      return true;
    },
    close(connId) {
      conns.get(connId)?.end();
    },
    stop() {
      for (const socket of conns.values()) socket.end();
      listener.stop(true);
      rmSync(socketPath, { force: true });
    },
  };
}
