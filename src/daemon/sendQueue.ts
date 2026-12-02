export const MAX_CONTENT_LENGTH = 2000;

export interface PayloadFile {
  name: string;
  data: Uint8Array | string;
}

export interface Payload {
  content?: string;
  files?: PayloadFile[];
  components?: unknown;
  /** Separated from the text before it by a blank line when merged. */
  spaced?: boolean;
}

export type SendFn = (threadId: string, payload: Payload) => Promise<unknown>;

export interface SendQueueOptions {
  maxPerWindow?: number;
  windowMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onDrop?: (threadId: string, payload: Payload, error: unknown, attempts: number) => void;
}

interface ThreadState {
  queue: Payload[];
  sentAt: number[];
  pump: Promise<void> | null;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isTextOnly(payload: Payload): boolean {
  return payload.files === undefined && payload.components === undefined && typeof payload.content === "string";
}

/** An error that retrying cannot fix, such as sending to a deleted thread. */
function isPermanent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { permanent?: unknown }).permanent === true;
}

function retryAfterMs(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("retryAfter" in error)) return undefined;
  const value = (error as { retryAfter: unknown }).retryAfter;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export class SendQueue {
  private readonly threads = new Map<string, ThreadState>();
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onDrop: NonNullable<SendQueueOptions["onDrop"]>;
  private stopped = false;

  constructor(
    private readonly sendFn: SendFn,
    opts: SendQueueOptions = {},
  ) {
    this.maxPerWindow = opts.maxPerWindow ?? 4;
    this.windowMs = opts.windowMs ?? 5000;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.retryBaseMs = opts.retryBaseMs ?? 1000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.onDrop =
      opts.onDrop ??
      ((threadId, _payload, error, attempts) =>
        console.warn(`[sendQueue] dropped payload for thread ${threadId} after ${attempts} attempts`, error));
  }

  enqueue(threadId: string, payload: Payload): void {
    if (this.stopped) return;
    let state = this.threads.get(threadId);
    if (!state) {
      state = { queue: [], sentAt: [], pump: null };
      this.threads.set(threadId, state);
    }
    state.queue.push(payload);
    if (!state.pump) {
      const s = state;
      s.pump = this.run(threadId, s).finally(() => {
        s.pump = null;
      });
    }
  }

  /** Removes and returns the payloads still waiting for a thread. */
  drain(threadId: string): Payload[] {
    const state = this.threads.get(threadId);
    if (!state) return [];
    return state.queue.splice(0);
  }

  async idle(): Promise<void> {
    for (;;) {
      const pumps = [...this.threads.values()].flatMap((s) => (s.pump ? [s.pump] : []));
      if (pumps.length === 0) return;
      await Promise.all(pumps);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const state of this.threads.values()) state.queue.length = 0;
    await this.idle();
  }

  private async run(threadId: string, state: ThreadState): Promise<void> {
    await Promise.resolve();
    while (!this.stopped && state.queue.length > 0) {
      await this.waitForSlot(state);
      if (this.stopped) return;
      const payload = this.take(state.queue);
      if (payload) await this.deliver(threadId, state, payload);
    }
  }

  private take(queue: Payload[]): Payload | undefined {
    const head = queue.shift();
    if (!head || !isTextOnly(head)) return head;
    let content = head.content ?? "";
    for (;;) {
      const next = queue[0];
      if (!next || !isTextOnly(next)) break;
      const joined = `${content}${next.spaced ? "\n\n" : "\n"}${next.content ?? ""}`;
      if (joined.length > MAX_CONTENT_LENGTH) break;
      content = joined;
      queue.shift();
    }
    return { content };
  }

  private async waitForSlot(state: ThreadState): Promise<void> {
    for (;;) {
      const now = this.now();
      while (state.sentAt.length > 0 && now - (state.sentAt[0] ?? 0) >= this.windowMs) state.sentAt.shift();
      if (state.sentAt.length < this.maxPerWindow) return;
      await this.sleep((state.sentAt[0] ?? now) + this.windowMs - now);
      if (this.stopped) return;
    }
  }

  private async deliver(threadId: string, state: ThreadState, payload: Payload): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      state.sentAt.push(this.now());
      try {
        await this.sendFn(threadId, payload);
        return;
      } catch (error) {
        if (attempt >= this.maxAttempts || isPermanent(error)) {
          this.onDrop(threadId, payload, error, attempt);
          return;
        }
        await this.sleep(retryAfterMs(error) ?? this.retryBaseMs * 2 ** (attempt - 1));
        if (this.stopped) return;
        await this.waitForSlot(state);
        if (this.stopped) return;
      }
    }
  }
}
