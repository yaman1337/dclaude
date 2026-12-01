import type { Socket } from "bun";
import {
  encode,
  LineDecoder,
  type ChannelToDaemon,
  type DaemonToChannel,
  type Message,
} from "../shared/protocol.ts";

export interface DaemonClientOptions {
  claudePid: number;
  onMessage: (message: DaemonToChannel) => void;
  log?: (message: string) => void;
  /** Max outbound messages held while disconnected; the oldest is dropped beyond this. */
  maxBuffer?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}

export class DaemonClient {
  private readonly claudePid: number;
  private readonly onMessage: (message: DaemonToChannel) => void;
  private readonly log: (message: string) => void;
  private readonly maxBuffer: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;

  private socket: Socket<undefined> | null = null;
  private decoder = this.newDecoder();
  private buffered: ChannelToDaemon[] = [];
  private unflushed: Uint8Array[] = [];
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    private readonly socketPath: string,
    opts: DaemonClientOptions,
  ) {
    this.claudePid = opts.claudePid;
    this.onMessage = opts.onMessage;
    this.log = opts.log ?? ((m) => console.error(m));
    this.maxBuffer = opts.maxBuffer ?? 100;
    this.initialBackoffMs = opts.initialBackoffMs ?? 250;
    this.maxBackoffMs = opts.maxBackoffMs ?? 10_000;
    this.connect();
  }

  get isConnected(): boolean {
    return this.socket !== null;
  }

  /** Writes now if connected, otherwise buffers. Returns false only after close(). */
  send(message: ChannelToDaemon): boolean {
    if (this.closed) return false;
    if (this.socket) {
      this.write(this.socket, message);
      return true;
    }
    this.buffered.push(message);
    if (this.buffered.length > this.maxBuffer) {
      const dropped = this.buffered.shift();
      this.log(`daemon client: buffer full (${this.maxBuffer}), dropped oldest ${dropped?.type} message`);
    }
    return true;
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.socket?.end();
    this.socket = null;
    this.buffered = [];
    this.unflushed = [];
  }

  private newDecoder(): LineDecoder {
    return new LineDecoder({
      onError: (error) => this.log(`daemon client: bad message from daemon: ${error}`),
    });
  }

  private connect(): void {
    if (this.closed) return;
    this.decoder = this.newDecoder();
    Bun.connect({
      unix: this.socketPath,
      socket: {
        open: (socket) => this.handleOpen(socket),
        data: (_socket, data) => this.handleData(this.decoder.push(data)),
        drain: (socket) => this.flushUnflushed(socket),
        close: (socket) => this.handleClose(socket),
        error: (_socket, err) => this.log(`daemon client: socket error: ${err.message}`),
      },
    }).catch((err: unknown) => {
      this.log(`daemon client: connect to ${this.socketPath} failed: ${(err as Error)?.message ?? err}`);
      this.scheduleReconnect();
    });
  }

  private handleOpen(socket: Socket<undefined>): void {
    if (this.closed) {
      socket.end();
      return;
    }
    this.socket = socket;
    this.attempt = 0;
    this.write(socket, { type: "channel_hello", claude_pid: this.claudePid });
    const pending = this.buffered;
    this.buffered = [];
    for (const message of pending) this.write(socket, message);
  }

  private handleData(messages: Message[]): void {
    for (const message of messages) {
      if (message.type !== "inbound" && message.type !== "permission_verdict") {
        this.log(`daemon client: ignoring unexpected ${message.type} message`);
        continue;
      }
      try {
        this.onMessage(message);
      } catch (err) {
        this.log(`daemon client: onMessage threw: ${(err as Error)?.stack ?? err}`);
      }
    }
  }

  private handleClose(socket: Socket<undefined>): void {
    if (this.socket !== socket) return;
    this.handleData(this.decoder.end());
    this.socket = null;
    if (this.unflushed.length > 0) {
      this.log("daemon client: connection closed with unwritten data; it was lost");
      this.unflushed = [];
    }
    if (this.closed) return;
    this.log("daemon client: disconnected from daemon");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.timer) return;
    const delay = Math.min(this.maxBackoffMs, this.initialBackoffMs * 2 ** this.attempt);
    this.attempt++;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  private write(socket: Socket<undefined>, message: Message): void {
    const bytes = new TextEncoder().encode(encode(message));
    if (this.unflushed.length > 0) {
      this.unflushed.push(bytes);
      return;
    }
    const n = socket.write(bytes);
    if (n < bytes.length) this.unflushed.push(bytes.subarray(Math.max(n, 0)));
  }

  private flushUnflushed(socket: Socket<undefined>): void {
    while (this.unflushed.length > 0) {
      const chunk = this.unflushed[0]!;
      const n = socket.write(chunk);
      if (n < chunk.length) {
        this.unflushed[0] = chunk.subarray(Math.max(n, 0));
        return;
      }
      this.unflushed.shift();
    }
  }
}
