import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Tailer, type TailerOptions } from "../src/daemon/tailer.ts";

const POLL_MS = 20;

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await Bun.sleep(5);
  }
}

let dir: string;
let file: string;
let tailers: Tailer[];

function tail(opts: TailerOptions = {}) {
  const lines: string[] = [];
  const errors: unknown[] = [];
  const t = new Tailer(file, (l) => lines.push(l), {
    pollIntervalMs: POLL_MS,
    onError: (e) => errors.push(e),
    ...opts,
  });
  tailers.push(t);
  return { t, lines, errors };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tailer-"));
  file = join(dir, "session.jsonl");
  tailers = [];
});

afterEach(() => {
  for (const t of tailers) t.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("Tailer", () => {
  test("from start emits existing and appended lines in order without duplicates", async () => {
    writeFileSync(file, "a\nb\n");
    const { t, lines, errors } = tail({ from: "start" });
    await t.start();
    expect(lines).toEqual(["a", "b"]);

    const expected = ["a", "b"];
    for (let i = 0; i < 200; i++) {
      appendFileSync(file, `line-${i}\n`);
      expected.push(`line-${i}`);
    }
    await waitFor(() => lines.length >= expected.length);
    await Bun.sleep(POLL_MS * 3);
    expect(lines).toEqual(expected);
    expect(errors).toEqual([]);
  });

  test("buffers a partial line until its newline arrives", async () => {
    writeFileSync(file, "");
    const { t, lines } = tail({ from: "start" });
    await t.start();

    appendFileSync(file, '{"a":');
    await Bun.sleep(POLL_MS * 3);
    expect(lines).toEqual([]);

    appendFileSync(file, "1}\nnext");
    await waitFor(() => lines.length === 1);
    expect(lines).toEqual(['{"a":1}']);

    appendFileSync(file, "\n");
    await waitFor(() => lines.length === 2);
    expect(lines).toEqual(['{"a":1}', "next"]);
  });

  test("handles multi-byte UTF-8 characters split across writes", async () => {
    writeFileSync(file, "");
    const { t, lines } = tail({ from: "start" });
    await t.start();

    const bytes = Buffer.from("héllo 👋\n", "utf8");
    const split = bytes.indexOf(0xf0) + 2;
    appendFileSync(file, bytes.subarray(0, split));
    await Bun.sleep(POLL_MS * 3);
    appendFileSync(file, bytes.subarray(split));
    await waitFor(() => lines.length === 1);
    expect(lines).toEqual(["héllo 👋"]);
  });

  test("from end skips existing content", async () => {
    writeFileSync(file, "old-1\nold-2\n");
    const { t, lines } = tail({ from: "end" });
    await t.start();
    expect(t.position).toBe(12);

    appendFileSync(file, "new-1\n");
    await waitFor(() => lines.length === 1);
    expect(lines).toEqual(["new-1"]);
  });

  test("starts tailing a file created later from offset 0", async () => {
    const { t, lines, errors } = tail({ from: "end" });
    await t.start();
    expect(lines).toEqual([]);

    writeFileSync(file, "first\nsecond\n");
    await waitFor(() => lines.length === 2);
    appendFileSync(file, "third\n");
    await waitFor(() => lines.length === 3);
    expect(lines).toEqual(["first", "second", "third"]);
    expect(errors).toEqual([]);
  });

  test("resets offset when the file is truncated", async () => {
    writeFileSync(file, "one\ntwo\n");
    const { t, lines } = tail({ from: "start" });
    await t.start();
    expect(lines).toEqual(["one", "two"]);

    truncateSync(file, 0);
    await waitFor(() => t.position === 0);
    appendFileSync(file, "three\n");
    await waitFor(() => lines.length === 3);
    expect(lines).toEqual(["one", "two", "three"]);
  });

  test("errors thrown by onLine are reported, not thrown", async () => {
    writeFileSync(file, "x\ny\n");
    const seen: string[] = [];
    const errors: unknown[] = [];
    const t = new Tailer(
      file,
      (l) => {
        seen.push(l);
        if (l === "x") throw new Error("boom");
      },
      { from: "start", pollIntervalMs: POLL_MS, onError: (e) => errors.push(e) },
    );
    tailers.push(t);
    await t.start();
    expect(seen).toEqual(["x", "y"]);
    expect(errors).toHaveLength(1);
  });

  test("stop releases watchers and timers", async () => {
    writeFileSync(file, "");
    const { t, lines } = tail({ from: "start" });
    await t.start();
    t.stop();
    appendFileSync(file, "after\n");
    await Bun.sleep(POLL_MS * 3);
    expect(lines).toEqual([]);
  });
});
