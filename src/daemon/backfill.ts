import { open } from "node:fs/promises";
import { parseLine } from "../core/transcript.ts";

export interface BackfillStart {
  offset: number;
  skipped: boolean;
}

const DEFAULT_WINDOW = 4 * 1024 * 1024;

/**
 * Where to start mirroring a transcript that already has history, so that only
 * the last `turns` user prompts (and everything after them) get posted. Only the
 * trailing `windowBytes` are scanned, so a multi-megabyte session costs one read.
 */
export async function backfillStart(path: string, turns: number, windowBytes = DEFAULT_WINDOW): Promise<BackfillStart> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return { offset: 0, skipped: false };
  }
  try {
    const { size } = await handle.stat();
    const windowStart = Math.max(0, size - windowBytes);
    const buf = Buffer.alloc(size - windowStart);
    await handle.read(buf, 0, buf.length, windowStart);

    let pos = 0;
    if (windowStart > 0) {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return { offset: size, skipped: true };
      pos = nl + 1;
    }
    const firstLine = windowStart + pos;
    const prompts: number[] = [];
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      const end = nl < 0 ? buf.length : nl;
      const line = buf.toString("utf8", pos, end);
      if (parseLine(line).some((e) => e.type === "user_prompt")) prompts.push(windowStart + pos);
      pos = end + 1;
    }

    if (prompts.length > turns) return { offset: prompts[prompts.length - turns]!, skipped: true };
    if (windowStart === 0) return { offset: 0, skipped: false };
    return { offset: prompts[0] ?? firstLine, skipped: true };
  } finally {
    await handle.close();
  }
}
