export interface HookHello {
  sessionId: string;
  transcriptPath: string;
  cwd: string;
  claudePid: number;
}

export interface Session {
  sessionId: string;
  transcriptPath: string;
  cwd: string;
  claudePid: number;
  channelConnId: string;
  threadId?: string;
}

export interface JoinEvent {
  kind: "join" | "rebind";
  session: Session;
  previousSessionId?: string;
  restored?: boolean;
}

export interface RegistryOptions {
  now?: () => number;
  echoTtlMs?: number;
}

export interface PersistedHook extends HookHello {
  offset?: number;
}

export interface RegistrySnapshot {
  threads: Record<string, string>;
  hooks?: PersistedHook[];
}

interface Injected {
  text: string;
  at: number;
}

const DEFAULT_ECHO_TTL_MS = 60_000;

export function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export class Registry {
  private readonly now: () => number;
  private readonly echoTtlMs: number;
  private readonly hooks = new Map<number, HookHello>();
  private readonly channels = new Map<number, string>();
  private readonly sessions = new Map<string, Session>();
  private readonly sessionByPid = new Map<number, string>();
  private readonly sessionByConn = new Map<string, string>();
  private readonly sessionByThread = new Map<string, string>();
  private readonly persisted = new Map<string, string>();
  private readonly offsets = new Map<string, number>();
  private readonly restored = new Set<number>();
  private readonly injected = new Map<string, Injected[]>();

  constructor(options: RegistryOptions = {}) {
    this.now = options.now ?? Date.now;
    this.echoTtlMs = options.echoTtlMs ?? DEFAULT_ECHO_TTL_MS;
  }

  static fromJSON(snapshot: RegistrySnapshot, options: RegistryOptions = {}): Registry {
    const registry = new Registry(options);
    for (const [sessionId, threadId] of Object.entries(snapshot.threads ?? {})) {
      if (typeof threadId === "string") registry.persisted.set(sessionId, threadId);
    }
    for (const hook of Array.isArray(snapshot.hooks) ? snapshot.hooks : []) {
      if (!isPersistedHook(hook)) continue;
      const { offset, ...hello } = hook;
      registry.hooks.set(hello.claudePid, hello);
      registry.restored.add(hello.claudePid);
      if (offset !== undefined) registry.offsets.set(hello.sessionId, offset);
    }
    return registry;
  }

  toJSON(): RegistrySnapshot {
    const hooks = [...this.hooks.values()].map((hello): PersistedHook => {
      const offset = this.offsets.get(hello.sessionId);
      return offset === undefined ? { ...hello } : { ...hello, offset };
    });
    return { threads: Object.fromEntries(this.persisted), hooks };
  }

  pruneHooks(isAlive: (pid: number) => boolean): HookHello[] {
    const pruned: HookHello[] = [];
    for (const [pid, hello] of this.hooks) {
      if (this.sessionByPid.has(pid) || isAlive(pid)) continue;
      this.hooks.delete(pid);
      this.restored.delete(pid);
      this.offsets.delete(hello.sessionId);
      pruned.push(hello);
    }
    return pruned;
  }

  setOffset(sessionId: string, offset: number): void {
    for (const hello of this.hooks.values()) {
      if (hello.sessionId === sessionId) {
        this.offsets.set(sessionId, offset);
        return;
      }
    }
  }

  getOffset(sessionId: string): number | undefined {
    return this.offsets.get(sessionId);
  }

  registerHook(hello: HookHello): JoinEvent | undefined {
    const pid = hello.claudePid;
    const replaced = this.hooks.get(pid);
    if (replaced && replaced.sessionId !== hello.sessionId) this.offsets.delete(replaced.sessionId);
    this.hooks.set(pid, { ...hello });
    this.restored.delete(pid);
    const existingId = this.sessionByPid.get(pid);
    if (existingId === hello.sessionId) {
      const session = this.sessions.get(existingId);
      if (session) {
        session.transcriptPath = hello.transcriptPath;
        session.cwd = hello.cwd;
      }
      return undefined;
    }
    if (existingId !== undefined) this.dropSession(existingId);
    const event = this.tryJoin(pid);
    if (event && existingId !== undefined) {
      event.kind = "rebind";
      event.previousSessionId = existingId;
    }
    return event;
  }

  channelHello(connId: string, claudePid: number): JoinEvent | undefined {
    const previousConn = this.channels.get(claudePid);
    if (previousConn !== undefined && previousConn !== connId) {
      const sessionId = this.sessionByConn.get(previousConn);
      if (sessionId !== undefined) this.dropSession(sessionId);
    }
    if (previousConn === connId && this.sessionByPid.has(claudePid)) return undefined;
    this.channels.set(claudePid, connId);
    return this.tryJoin(claudePid);
  }

  removeBySession(sessionId: string): Session | undefined {
    const session = this.sessions.get(sessionId);
    for (const [pid, hello] of this.hooks) {
      if (hello.sessionId === sessionId) {
        this.hooks.delete(pid);
        this.restored.delete(pid);
      }
    }
    this.offsets.delete(sessionId);
    if (session) this.dropSession(sessionId);
    return session;
  }

  removeByConn(connId: string): Session | undefined {
    const sessionId = this.sessionByConn.get(connId);
    const session = sessionId !== undefined ? this.sessions.get(sessionId) : undefined;
    for (const [pid, conn] of this.channels) {
      if (conn === connId) this.channels.delete(pid);
    }
    if (sessionId !== undefined) this.dropSession(sessionId);
    return session;
  }

  setThread(sessionId: string, threadId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.threadId !== undefined) this.sessionByThread.delete(session.threadId);
    session.threadId = threadId;
    this.sessionByThread.set(threadId, sessionId);
    this.persisted.set(sessionId, threadId);
    return true;
  }

  /** Unbinds a deleted thread from every session; returns the affected session ids. */
  forgetThread(threadId: string): string[] {
    const ids: string[] = [];
    for (const [sessionId, t] of this.persisted) {
      if (t !== threadId) continue;
      this.persisted.delete(sessionId);
      ids.push(sessionId);
    }
    const live = this.sessionByThread.get(threadId);
    if (live !== undefined) {
      this.sessionByThread.delete(threadId);
      const session = this.sessions.get(live);
      if (session) session.threadId = undefined;
      if (!ids.includes(live)) ids.push(live);
    }
    return ids;
  }

  getPersistedThread(sessionId: string): string | undefined {
    return this.persisted.get(sessionId);
  }

  getBySession(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  getByConn(connId: string): Session | undefined {
    const sessionId = this.sessionByConn.get(connId);
    return sessionId !== undefined ? this.sessions.get(sessionId) : undefined;
  }

  getByThread(threadId: string): Session | undefined {
    const sessionId = this.sessionByThread.get(threadId);
    return sessionId !== undefined ? this.sessions.get(sessionId) : undefined;
  }

  list(): Session[] {
    return [...this.sessions.values()];
  }

  markInjected(sessionId: string, text: string): void {
    const entries = this.liveInjected(sessionId);
    entries.push({ text: normalizeText(text), at: this.now() });
    this.injected.set(sessionId, entries);
  }

  consumeEcho(sessionId: string, text: string): boolean {
    const entries = this.liveInjected(sessionId);
    const index = entries.findIndex((entry) => entry.text === normalizeText(text));
    if (index !== -1) entries.splice(index, 1);
    if (entries.length === 0) this.injected.delete(sessionId);
    else this.injected.set(sessionId, entries);
    return index !== -1;
  }

  private liveInjected(sessionId: string): Injected[] {
    const cutoff = this.now() - this.echoTtlMs;
    return (this.injected.get(sessionId) ?? []).filter((entry) => entry.at > cutoff);
  }

  private tryJoin(pid: number): JoinEvent | undefined {
    const hello = this.hooks.get(pid);
    const connId = this.channels.get(pid);
    if (!hello || connId === undefined) return undefined;
    this.dropSession(hello.sessionId);
    const session: Session = {
      sessionId: hello.sessionId,
      transcriptPath: hello.transcriptPath,
      cwd: hello.cwd,
      claudePid: pid,
      channelConnId: connId,
    };
    this.sessions.set(session.sessionId, session);
    this.sessionByPid.set(pid, session.sessionId);
    this.sessionByConn.set(connId, session.sessionId);
    return this.restored.delete(pid) ? { kind: "join", session, restored: true } : { kind: "join", session };
  }

  private dropSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    if (this.sessionByPid.get(session.claudePid) === sessionId) this.sessionByPid.delete(session.claudePid);
    if (this.sessionByConn.get(session.channelConnId) === sessionId) this.sessionByConn.delete(session.channelConnId);
    if (session.threadId !== undefined && this.sessionByThread.get(session.threadId) === sessionId) {
      this.sessionByThread.delete(session.threadId);
    }
    this.injected.delete(sessionId);
  }
}

function isPersistedHook(value: unknown): value is PersistedHook {
  if (typeof value !== "object" || value === null) return false;
  const h = value as Record<string, unknown>;
  return (
    typeof h.sessionId === "string" &&
    typeof h.transcriptPath === "string" &&
    typeof h.cwd === "string" &&
    Number.isInteger(h.claudePid) &&
    (h.offset === undefined || (Number.isInteger(h.offset) && (h.offset as number) >= 0))
  );
}
