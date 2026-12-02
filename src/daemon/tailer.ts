import { watch, type FSWatcher } from "node:fs";
import { open, stat } from "node:fs/promises";

export interface TailerOptions {
  from?: "start" | "end" | number;
  pollIntervalMs?: number;
  onError?: (err: unknown) => void;
}

const CHUNK_SIZE = 64 * 1024;

export class Tailer {
  private readonly from: "start" | "end" | number;
  private readonly pollIntervalMs: number;
  private readonly onError?: (err: unknown) => void;

  private offset = 0;
  private ino: number | null = null;
  private emitted = 0;
  private partial: Buffer = Buffer.alloc(0);
  private watcher: FSWatcher | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private stopped = false;
  private firstCheck = true;
  private reading = false;
  private rerun = false;
  private idle: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly onLine: (line: string) => void,
    opts: TailerOptions = {},
  ) {
    this.from = opts.from ?? "end";
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000;
    this.onError = opts.onError;
  }

  start(): Promise<void> {
    if (this.started) return this.idle;
    this.started = true;
    this.timer = setInterval(() => this.schedule(), this.pollIntervalMs);
    return this.schedule();
  }

  /** Reads whatever has been appended since the last read. */
  poll(): Promise<void> {
    return this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.closeWatcher();
  }

  get position(): number {
    return this.offset;
  }

  /** Byte offset just past the last line handed to onLine. */
  get lineEnd(): number {
    return this.emitted;
  }

  private schedule(): Promise<void> {
    if (this.stopped) return this.idle;
    if (this.reading) {
      this.rerun = true;
      return this.idle;
    }
    this.reading = true;
    this.idle = this.drain();
    return this.idle;
  }

  private async drain(): Promise<void> {
    try {
      do {
        this.rerun = false;
        await this.readAvailable();
      } while (this.rerun && !this.stopped);
    } catch (err) {
      this.report(err);
    } finally {
      this.reading = false;
    }
  }

  private async readAvailable(): Promise<void> {
    let st;
    try {
      st = await stat(this.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.firstCheck = false;
        if (this.ino !== null) this.reset(null);
        this.closeWatcher();
        return;
      }
      throw err;
    }

    if (this.firstCheck) {
      this.firstCheck = false;
      this.ino = st.ino;
      if (this.from === "end") this.offset = st.size;
      else if (typeof this.from === "number" && this.from <= st.size) this.offset = this.from;
      this.emitted = this.offset;
    } else if (this.ino !== st.ino) {
      this.closeWatcher();
      this.reset(st.ino);
    } else if (st.size < this.offset) {
      this.reset(st.ino);
    }

    this.ensureWatcher();
    if (st.size <= this.offset) return;

    const fh = await open(this.path, "r");
    try {
      const buf = Buffer.alloc(CHUNK_SIZE);
      while (!this.stopped) {
        const { bytesRead } = await fh.read(buf, 0, CHUNK_SIZE, this.offset);
        if (bytesRead === 0) break;
        this.offset += bytesRead;
        this.consume(buf.subarray(0, bytesRead));
      }
    } finally {
      await fh.close();
    }
  }

  private consume(chunk: Buffer): void {
    const data = this.partial.length > 0 ? Buffer.concat([this.partial, chunk]) : chunk;
    let start = 0;
    for (let nl = data.indexOf(10); nl !== -1; nl = data.indexOf(10, start)) {
      if (this.stopped) break;
      const line = data.toString("utf8", start, nl);
      this.emitted += nl + 1 - start;
      start = nl + 1;
      try {
        this.onLine(line);
      } catch (err) {
        this.report(err);
      }
    }
    this.partial = Buffer.from(data.subarray(start));
  }

  private reset(ino: number | null): void {
    this.ino = ino;
    this.offset = 0;
    this.emitted = 0;
    this.partial = Buffer.alloc(0);
  }

  private ensureWatcher(): void {
    if (this.watcher || this.stopped) return;
    try {
      this.watcher = watch(this.path, () => this.schedule());
      this.watcher.on("error", (err) => {
        this.closeWatcher();
        this.report(err);
      });
    } catch (err) {
      this.watcher = null;
      this.report(err);
    }
  }

  private closeWatcher(): void {
    if (!this.watcher) return;
    try {
      this.watcher.close();
    } catch {}
    this.watcher = null;
  }

  private report(err: unknown): void {
    if (!this.onError) return;
    try {
      this.onError(err);
    } catch {}
  }
}
