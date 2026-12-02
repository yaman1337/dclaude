import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatUsage, latestSnapshot, parseSnapshot, readSnapshot } from "../src/daemon/usage.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "usage-"));
  mkdirSync(join(dir, "status"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-02T07:00:00Z");
const status = (o: Record<string, unknown>) => JSON.stringify(o);
const full = status({
  model: { display_name: "Opus 5.5" },
  effort: { level: "medium" },
  context_window: { used_percentage: 18.4 },
  cost: { total_cost_usd: 545.551 },
  rate_limits: {
    five_hour: { used_percentage: 41, resets_at: NOW / 1000 + 2 * 3600 + 19 * 60 },
    seven_day: { used_percentage: 65, resets_at: NOW / 1000 + 38 * 3600 },
  },
});

describe("usage", () => {
  test("parses the status line JSON, tolerating missing fields", () => {
    expect(parseSnapshot("s", full, 1)).toMatchObject({ model: "Opus 5.5", effort: "medium", contextPct: 18.4, costUsd: 545.551 });
    expect(parseSnapshot("s", status({}), 1)).toEqual({ sessionId: "s", updatedAt: 1 });
    expect(parseSnapshot("s", "nope", 1)).toBeUndefined();
  });

  test("formats limits with bars and resets, and this session's details", () => {
    const snap = parseSnapshot("s", full, NOW - 12_000)!;
    expect(formatUsage(snap, snap, NOW)).toBe(
      [
        "**📊 Usage**",
        "5-hour: ▰▰▰▰▱▱▱▱▱▱ **41%** · resets in 2h 19m",
        "7-day: ▰▰▰▰▰▰▰▱▱▱ **65%** · resets in 1d 14h",
        "This session: Opus 5.5 (medium) · context 18% · $545.55 this session",
        "-# updated 12s ago",
      ].join("\n"),
    );
    expect(formatUsage(undefined, undefined, NOW)).toContain("No usage data yet");
  });

  test("latestSnapshot picks the newest file that has rate limits", () => {
    writeFileSync(join(dir, "status", "old.json"), full);
    utimesSync(join(dir, "status", "old.json"), new Date(NOW - 60_000), new Date(NOW - 60_000));
    writeFileSync(join(dir, "status", "new.json"), full);
    writeFileSync(join(dir, "status", "nolimits.json"), status({ model: { display_name: "x" } }));
    expect(latestSnapshot(dir)?.sessionId).toBe("new");
    expect(readSnapshot(dir, "missing")).toBeUndefined();
  });
});
