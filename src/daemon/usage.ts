import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatDuration } from "./status.ts";

/**
 * The JSON Claude Code feeds its status line, saved per session by the user's
 * status line script into `<stateDir>/status/<session-id>.json`.
 */
export interface UsageSnapshot {
  sessionId: string;
  updatedAt: number;
  model?: string;
  effort?: string;
  contextPct?: number;
  costUsd?: number;
  fiveHour?: { pct: number; resetsAt?: number };
  sevenDay?: { pct: number; resetsAt?: number };
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

function window(v: unknown): UsageSnapshot["fiveHour"] {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  const pct = num(o.used_percentage);
  if (pct === undefined) return undefined;
  const resets = num(o.resets_at);
  return resets === undefined ? { pct } : { pct, resetsAt: resets * 1000 };
}

export function parseSnapshot(sessionId: string, raw: string, updatedAt: number): UsageSnapshot | undefined {
  let o: Record<string, any>;
  try {
    o = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof o !== "object" || o === null) return undefined;
  const snap: UsageSnapshot = { sessionId, updatedAt };
  const model = str(o.model?.display_name);
  if (model) snap.model = model;
  const effort = str(o.effort?.level);
  if (effort) snap.effort = effort;
  const ctx = num(o.context_window?.used_percentage);
  if (ctx !== undefined) snap.contextPct = ctx;
  const cost = num(o.cost?.total_cost_usd);
  if (cost !== undefined) snap.costUsd = cost;
  const five = window(o.rate_limits?.five_hour);
  if (five) snap.fiveHour = five;
  const seven = window(o.rate_limits?.seven_day);
  if (seven) snap.sevenDay = seven;
  return snap;
}

export function readSnapshot(stateDir: string, sessionId: string): UsageSnapshot | undefined {
  const path = join(stateDir, "status", `${sessionId}.json`);
  try {
    return parseSnapshot(sessionId, readFileSync(path, "utf8"), statSync(path).mtimeMs);
  } catch {
    return undefined;
  }
}

/** The most recently updated snapshot that has account rate limits. */
export function latestSnapshot(stateDir: string): UsageSnapshot | undefined {
  let best: UsageSnapshot | undefined;
  let names: string[];
  try {
    names = readdirSync(join(stateDir, "status"));
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const snap = readSnapshot(stateDir, name.slice(0, -5));
    if (!snap || (!snap.fiveHour && !snap.sevenDay)) continue;
    if (!best || snap.updatedAt > best.updatedAt) best = snap;
  }
  return best;
}

function bar(pct: number): string {
  const filled = Math.max(0, Math.min(10, Math.round(pct / 10)));
  return `${"▰".repeat(filled)}${"▱".repeat(10 - filled)}`;
}

function windowLine(label: string, w: UsageSnapshot["fiveHour"], now: number): string | undefined {
  if (!w) return undefined;
  if (w.resetsAt !== undefined && w.resetsAt <= now) return `${label}: reset`;
  const left = w.resetsAt !== undefined ? ` · resets in ${formatDuration(w.resetsAt - now)}` : "";
  return `${label}: ${bar(w.pct)} **${Math.round(w.pct)}%**${left}`;
}

/** Account limits from the freshest snapshot, plus this session's model, context and cost when known. */
export function formatUsage(account: UsageSnapshot | undefined, session: UsageSnapshot | undefined, now: number): string {
  if (!account && !session) {
    return "No usage data yet. It comes from the Claude Code status line, so it appears once a session has made a request.";
  }
  const lines: string[] = ["**📊 Usage**"];
  const limits = [windowLine("5-hour", account?.fiveHour, now), windowLine("7-day", account?.sevenDay, now)].filter(Boolean);
  lines.push(...(limits as string[]));
  if (session) {
    const parts: string[] = [];
    if (session.model) parts.push(`${session.model}${session.effort ? ` (${session.effort})` : ""}`);
    if (session.contextPct !== undefined) parts.push(`context ${Math.round(session.contextPct)}%`);
    if (session.costUsd !== undefined) parts.push(`$${session.costUsd.toFixed(2)} this session`);
    if (parts.length) lines.push(`This session: ${parts.join(" · ")}`);
  }
  const updated = Math.max(account?.updatedAt ?? 0, session?.updatedAt ?? 0);
  if (updated > 0) lines.push(`-# updated ${formatDuration(Math.max(0, now - updated))} ago`);
  return lines.join("\n");
}
