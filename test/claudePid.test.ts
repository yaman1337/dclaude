import { describe, expect, test } from "bun:test";
import { resolveClaudePid, type PsInfo } from "../src/shared/claudePid.ts";

function fakePs(table: Record<number, PsInfo>) {
  return (pid: number) => table[pid];
}

const noEnv = {};

describe("resolveClaudePid", () => {
  test("matches startPid itself when it is claude", () => {
    const ps = fakePs({ 100: { ppid: 50, comm: "claude" } });
    expect(resolveClaudePid({ startPid: 100, ps, env: noEnv })).toBe(100);
  });

  test("direct parent with full path comm", () => {
    const ps = fakePs({
      200: { ppid: 100, comm: "/Users/me/.bun/bin/bun" },
      100: { ppid: 1, comm: "/Users/me/.local/bin/claude" },
    });
    expect(resolveClaudePid({ startPid: 200, ps, env: noEnv })).toBe(100);
  });

  test("shell-wrapped parent", () => {
    const ps = fakePs({
      300: { ppid: 200, comm: "/bin/sh" },
      200: { ppid: 100, comm: "-/bin/zsh" },
      100: { ppid: 1, comm: "/Users/me/.local/share/claude/versions/2.1.333" },
    });
    expect(resolveClaudePid({ startPid: 300, ps, env: noEnv })).toBe(100);
  });

  test("does not match lookalike names", () => {
    const ps = fakePs({
      300: { ppid: 200, comm: "claude-discord-bridge" },
      200: { ppid: 1, comm: "/usr/bin/notclaude" },
    });
    expect(resolveClaudePid({ startPid: 300, ps, env: noEnv })).toBe(300);
  });

  test("configurable regex", () => {
    const ps = fakePs({
      300: { ppid: 200, comm: "/bin/sh" },
      200: { ppid: 1, comm: "node" },
    });
    expect(resolveClaudePid({ startPid: 300, ps, env: noEnv, match: /^node$/ })).toBe(200);
  });

  test("env override short-circuits the walk", () => {
    let calls = 0;
    const ps = (_pid: number) => {
      calls++;
      return undefined;
    };
    expect(resolveClaudePid({ startPid: 300, ps, env: { CLAUDE_BRIDGE_PID: "4242" } })).toBe(4242);
    expect(calls).toBe(0);
  });

  test("invalid env override is ignored", () => {
    const ps = fakePs({ 300: { ppid: 1, comm: "claude" } });
    expect(resolveClaudePid({ startPid: 300, ps, env: { CLAUDE_BRIDGE_PID: "abc" } })).toBe(300);
  });

  test("no match falls back to startPid", () => {
    const ps = fakePs({
      300: { ppid: 200, comm: "/bin/sh" },
      200: { ppid: 1, comm: "/sbin/launchd" },
    });
    expect(resolveClaudePid({ startPid: 300, ps, env: noEnv })).toBe(300);
  });

  test("stops after 8 hops", () => {
    const table: Record<number, PsInfo> = {};
    for (let p = 20; p > 10; p--) table[p] = { ppid: p - 1, comm: "/bin/sh" };
    table[10] = { ppid: 1, comm: "claude" };
    expect(resolveClaudePid({ startPid: 20, ps: fakePs(table), env: noEnv })).toBe(20);
    expect(resolveClaudePid({ startPid: 17, ps: fakePs(table), env: noEnv })).toBe(10);
  });

  test("ps failure falls back without throwing", () => {
    expect(resolveClaudePid({ startPid: 300, ps: () => undefined, env: noEnv })).toBe(300);
    const throwing = () => {
      throw new Error("ps exploded");
    };
    expect(resolveClaudePid({ startPid: 300, ps: throwing, env: noEnv })).toBe(300);
  });
});
