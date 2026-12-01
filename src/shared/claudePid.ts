export type PsInfo = { ppid: number; comm: string };
export type PsLookup = (pid: number) => PsInfo | undefined;

export type ResolveClaudePidOptions = {
  startPid?: number;
  ps?: PsLookup;
  // Tested against the full comm; the default matches a basename of "claude"
  // or a versioned binary under .../claude/versions/<version>.
  match?: RegExp;
  env?: Record<string, string | undefined>;
  maxHops?: number;
};

export const DEFAULT_CLAUDE_MATCH = /(?:^|\/)claude$|\/claude\/versions\/[^/]+$/;

export const psLookup: PsLookup = (pid) => {
  try {
    const res = Bun.spawnSync(["ps", "-o", "ppid=,comm=", "-p", String(pid)], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (res.exitCode !== 0) return undefined;
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(res.stdout.toString().split("\n")[0] ?? "");
    if (!m) return undefined;
    return { ppid: Number(m[1]), comm: m[2] ?? "" };
  } catch {
    return undefined;
  }
};

// Synchronous: spawns `ps` once per hop (at most maxHops, default 8).
export function resolveClaudePid(opts: ResolveClaudePidOptions = {}): number {
  const env = opts.env ?? process.env;
  const override = Number(env.CLAUDE_BRIDGE_PID);
  if (env.CLAUDE_BRIDGE_PID && Number.isInteger(override) && override > 0) return override;

  const startPid = opts.startPid ?? process.ppid;
  const ps = opts.ps ?? psLookup;
  const match = opts.match ?? DEFAULT_CLAUDE_MATCH;
  const maxHops = opts.maxHops ?? 8;

  try {
    let pid = startPid;
    for (let hop = 0; hop < maxHops && pid > 1; hop++) {
      const info = ps(pid);
      if (!info) break;
      if (match.test(info.comm.trim())) return pid;
      pid = info.ppid;
    }
  } catch {}
  return startPid;
}
