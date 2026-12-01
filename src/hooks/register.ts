import { resolveClaudePid } from "../shared/claudePid.ts";
import { loadClientConfig } from "../shared/config.ts";
import { encode, type HookMessage } from "../shared/protocol.ts";

const TIMEOUT_MS = 500;

export type RegisterDeps = {
  socketPath: string;
  resolvePid: () => number;
  send: (socketPath: string, line: string) => Promise<void>;
  log: (message: string) => void;
};

function str(o: Record<string, unknown>, key: string): string | undefined {
  const v = o[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function buildMessage(
  mode: string | undefined,
  stdinText: string,
  resolvePid: () => number,
): HookMessage | string {
  if (mode !== "start" && mode !== "end") return `unknown mode: ${String(mode)}`;
  let input: unknown;
  try {
    input = JSON.parse(stdinText);
  } catch {
    return "stdin is not valid JSON";
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return "stdin is not a JSON object";
  }
  const o = input as Record<string, unknown>;
  const session_id = str(o, "session_id");
  if (!session_id) return "missing session_id";
  if (mode === "end") return { type: "hook_session_end", session_id };
  const transcript_path = str(o, "transcript_path");
  const cwd = str(o, "cwd");
  if (!transcript_path) return "missing transcript_path";
  if (!cwd) return "missing cwd";
  return { type: "hook_session_start", session_id, transcript_path, cwd, claude_pid: resolvePid() };
}

export function sendLine(socketPath: string, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let pending = Buffer.from(line);
    const flush = (socket: { write(data: Uint8Array): number; end(): void }) => {
      const written = socket.write(pending);
      if (written > 0) pending = pending.subarray(written);
      if (pending.length === 0) socket.end();
    };
    Bun.connect({
      unix: socketPath,
      socket: {
        open: flush,
        drain: flush,
        data() {},
        close() {
          if (pending.length === 0) resolve();
          else reject(new Error("socket closed before the message was written"));
        },
        error(_socket, err) {
          reject(err);
        },
        connectError(_socket, err) {
          reject(err);
        },
      },
    }).catch(reject);
  });
}

export async function run(argv: string[], stdinText: string, deps: RegisterDeps): Promise<void> {
  try {
    const message = buildMessage(argv[0], stdinText, deps.resolvePid);
    if (typeof message === "string") {
      deps.log(message);
      return;
    }
    await deps.send(deps.socketPath, encode(message));
  } catch (err) {
    deps.log(err instanceof Error ? err.message : String(err));
  }
}

async function main(): Promise<void> {
  const timer = setTimeout(() => process.exit(0), TIMEOUT_MS);
  const debug = Boolean(process.env.BRIDGE_DEBUG);
  const log = (message: string) => {
    if (debug) process.stderr.write(`[bridge register] ${message}\n`);
  };
  try {
    const stdinText = await Bun.stdin.text();
    await run(process.argv.slice(2), stdinText, {
      socketPath: loadClientConfig().socketPath,
      resolvePid: () => resolveClaudePid(),
      send: sendLine,
      log,
    });
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
  }
  clearTimeout(timer);
  process.exit(0);
}

if (import.meta.main) {
  void main().catch(() => process.exit(0));
}
