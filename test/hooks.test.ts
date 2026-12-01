import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { run, type RegisterDeps } from "../src/hooks/register.ts";

const SCRIPT = join(import.meta.dir, "..", "src", "hooks", "register.ts");

const startInput = JSON.stringify({
  session_id: "sess-1",
  transcript_path: "/tmp/t.jsonl",
  cwd: "/work",
  hook_event_name: "SessionStart",
  source: "startup",
});

let dir: string;

beforeEach(() => {
  // Unix socket paths are length-limited, so avoid the long macOS os.tmpdir().
  dir = mkdtempSync("/tmp/cdb-hook-");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function listen(socketPath: string) {
  let buffer = "";
  let resolveLine: (line: string) => void = () => {};
  const received = new Promise<string>((resolve) => {
    resolveLine = resolve;
  });
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(_socket, chunk) {
        buffer += chunk.toString();
      },
      close() {
        resolveLine(buffer);
      },
    },
  });
  return { server, received };
}

async function spawnScript(mode: string, stdin: string, env: Record<string, string> = {}) {
  const started = performance.now();
  const proc = Bun.spawn(["bun", "run", SCRIPT, mode], {
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, BRIDGE_STATE_DIR: dir, CLAUDE_BRIDGE_PID: "4242", BRIDGE_DEBUG: "", ...env },
  });
  const [exitCode, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  return { exitCode, stdout, elapsed: performance.now() - started };
}

describe("register hook script", () => {
  test("start sends hook_session_start with the resolved pid", async () => {
    const { server, received } = listen(join(dir, "bridge.sock"));
    try {
      const res = await spawnScript("start", startInput);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("");
      expect(JSON.parse(await received)).toEqual({
        type: "hook_session_start",
        session_id: "sess-1",
        transcript_path: "/tmp/t.jsonl",
        cwd: "/work",
        claude_pid: 4242,
      });
    } finally {
      server.stop(true);
    }
  });

  test("end sends hook_session_end", async () => {
    const { server, received } = listen(join(dir, "bridge.sock"));
    try {
      const input = JSON.stringify({ session_id: "sess-1", hook_event_name: "SessionEnd" });
      const res = await spawnScript("end", input);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("");
      expect(await received).toBe('{"type":"hook_session_end","session_id":"sess-1"}\n');
    } finally {
      server.stop(true);
    }
  });

  test("missing socket exits 0 quickly and silently", async () => {
    const res = await spawnScript("start", startInput);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.elapsed).toBeLessThan(1000);
  });

  test("garbage stdin exits 0 quickly and silently", async () => {
    const { server } = listen(join(dir, "bridge.sock"));
    try {
      const res = await spawnScript("start", "not json {");
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("");
      expect(res.elapsed).toBeLessThan(1000);
    } finally {
      server.stop(true);
    }
  });

  test("unknown mode exits 0 silently", async () => {
    const res = await spawnScript("bogus", startInput);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("");
  });
});

describe("run", () => {
  function deps(sent: string[], logs: string[]): RegisterDeps {
    return {
      socketPath: "/nowhere.sock",
      resolvePid: () => 7,
      send: async (_path, line) => {
        sent.push(line);
      },
      log: (m) => logs.push(m),
    };
  }

  test("rejects a start payload missing cwd", async () => {
    const sent: string[] = [];
    const logs: string[] = [];
    await run(["start"], JSON.stringify({ session_id: "s", transcript_path: "/t" }), deps(sent, logs));
    expect(sent).toEqual([]);
    expect(logs).toEqual(["missing cwd"]);
  });

  test("swallows send failures", async () => {
    const logs: string[] = [];
    const d = deps([], logs);
    d.send = async () => {
      throw new Error("ENOENT");
    };
    await run(["end"], JSON.stringify({ session_id: "s" }), d);
    expect(logs).toEqual(["ENOENT"]);
  });
});
