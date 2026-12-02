import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillStart } from "../src/daemon/backfill.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "backfill-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const user = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n";
const asst = (text: string) =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";

describe("backfillStart", () => {
  test("a missing file starts at 0", async () => {
    expect(await backfillStart(join(dir, "nope.jsonl"), 3)).toEqual({ offset: 0, skipped: false });
  });

  test("short history is mirrored whole", async () => {
    const path = join(dir, "t.jsonl");
    writeFileSync(path, user("a") + asst("b"));
    expect(await backfillStart(path, 3)).toEqual({ offset: 0, skipped: false });
  });

  test("starts at the Nth-from-last prompt", async () => {
    const path = join(dir, "t.jsonl");
    const head = user("one") + asst("x") + user("two") + asst("y");
    writeFileSync(path, head + user("three") + asst("z"));
    expect(await backfillStart(path, 1)).toEqual({ offset: Buffer.byteLength(head), skipped: true });
  });

  test("only scans the trailing window and starts on a line boundary", async () => {
    const path = join(dir, "t.jsonl");
    const filler = asst("f".repeat(500));
    const body = filler.repeat(20);
    writeFileSync(path, user("old") + body + user("recent") + asst("r"));
    const res = await backfillStart(path, 5, 2000);
    expect(res.skipped).toBe(true);
    expect(res.offset).toBe(Buffer.byteLength(user("old") + body));
  });

  test("a window with no prompt starts at its first whole line", async () => {
    const path = join(dir, "t.jsonl");
    const line = asst("f".repeat(500));
    writeFileSync(path, user("old") + line.repeat(10));
    const res = await backfillStart(path, 3, 1200);
    expect(res.skipped).toBe(true);
    const size = Buffer.byteLength(user("old") + line.repeat(10));
    expect((size - res.offset) % Buffer.byteLength(line)).toBe(0);
  });
});
