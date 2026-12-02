import { randomBytes } from "node:crypto";
import { loadClientConfig } from "../shared/config.ts";
import { encode, LineDecoder, parseQuestions, type AskAnswer } from "../shared/protocol.ts";

/**
 * PreToolUse hook for AskUserQuestion. It hands the questions to the daemon,
 * which asks them in Discord when the user is driving the session from there.
 * With answers it prints `allow` plus `updatedInput.answers`, which makes
 * Claude Code skip its terminal dialog. Without them (daemon down, the user is
 * at the terminal, or nobody answered in time) it prints nothing, and the
 * normal terminal dialog appears.
 */

/** Must stay below the hook's `timeout` in settings.json. */
const DEFAULT_WAIT_MS = 20 * 60_000;

export type AskDeps = {
  socketPath: string;
  waitMs: number;
  requestId: () => string;
  exchange: (socketPath: string, line: string, requestId: string, waitMs: number) => Promise<AskAnswer | undefined>;
  log: (message: string) => void;
};

export function hookOutput(toolInput: Record<string, unknown>, answers: Record<string, string>): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: { ...toolInput, answers },
    },
  });
}

/** Returns the stdout to print, or "" to let the terminal dialog run. */
export async function run(stdinText: string, deps: AskDeps): Promise<string> {
  let input: unknown;
  try {
    input = JSON.parse(stdinText);
  } catch {
    deps.log("stdin is not valid JSON");
    return "";
  }
  if (typeof input !== "object" || input === null) return "";
  const o = input as Record<string, unknown>;
  const sessionId = typeof o.session_id === "string" ? o.session_id : "";
  const toolInput = o.tool_input;
  if (o.tool_name !== "AskUserQuestion" || !sessionId || typeof toolInput !== "object" || toolInput === null) {
    return "";
  }
  const questions = parseQuestions((toolInput as Record<string, unknown>).questions);
  if (!questions) {
    deps.log("unusable questions input");
    return "";
  }
  const requestId = deps.requestId();
  try {
    const reply = await deps.exchange(
      deps.socketPath,
      encode({ type: "ask_request", request_id: requestId, session_id: sessionId, questions }),
      requestId,
      deps.waitMs,
    );
    if (!reply?.answers) return "";
    return hookOutput(toolInput as Record<string, unknown>, reply.answers);
  } catch (err) {
    deps.log(err instanceof Error ? err.message : String(err));
    return "";
  }
}

/** Sends one line and waits for the matching ask_answer, or resolves undefined on close/timeout. */
export function exchange(socketPath: string, line: string, requestId: string, waitMs: number): Promise<AskAnswer | undefined> {
  return new Promise((resolve, reject) => {
    const decoder = new LineDecoder();
    let settled = false;
    let sock: { end(): void } | undefined;
    const finish = (value: AskAnswer | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock?.end();
      } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), waitMs);
    Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          sock = socket;
          socket.write(line);
        },
        data(_socket, data) {
          for (const msg of decoder.push(data)) {
            if (msg.type === "ask_answer" && msg.request_id === requestId) finish(msg);
          }
        },
        close() {
          finish(undefined);
        },
        error(_socket, err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        },
        connectError(_socket, err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        },
      },
    }).catch((err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function main(): Promise<void> {
  const debug = Boolean(process.env.BRIDGE_DEBUG);
  const log = (message: string) => {
    if (debug) process.stderr.write(`[bridge ask] ${message}\n`);
  };
  const envWait = Number(process.env.BRIDGE_ASK_WAIT_MS);
  let out = "";
  try {
    out = await run(await Bun.stdin.text(), {
      socketPath: loadClientConfig().socketPath,
      waitMs: Number.isFinite(envWait) && envWait > 0 ? envWait : DEFAULT_WAIT_MS,
      requestId: () => randomBytes(6).toString("hex"),
      exchange,
      log,
    });
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
  }
  if (out) process.stdout.write(`${out}\n`);
  process.exit(0);
}

if (import.meta.main) {
  void main().catch(() => process.exit(0));
}
