import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSkillListing, SkillIndex } from "../src/daemon/skills.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "skills-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const listing = (content: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "attachment", isSidechain: false, attachment: { type: "skill_listing", content }, ...extra }) + "\n";

describe("parseSkillListing", () => {
  test("reads plugin-namespaced names, descriptions and HTML entities", () => {
    expect(
      parseSkillListing(
        "- harness:decide: Record a decision\n- self-review: Review &lt;your&gt; diff\n- ship-local (ship): Ship it\n- bare\nnot a skill line",
      ),
    ).toEqual([
      { name: "harness:decide", description: "Record a decision" },
      { name: "self-review", description: "Review <your> diff" },
      { name: "ship-local", description: "(/ship) Ship it" },
      { name: "bare", description: "" },
    ]);
  });
});

describe("SkillIndex", () => {
  test("uses the latest listing, skips sidechains, and picks up later appends", async () => {
    const path = join(dir, "t.jsonl");
    writeFileSync(path, listing("- old: x") + '{"type":"user"}\n' + listing("- sub: y", { isSidechain: true }));
    const index = new SkillIndex(path);
    expect(await index.list()).toEqual([{ name: "old", description: "x" }]);
    appendFileSync(path, listing("- new: z\n- other: w"));
    expect((await index.list()).map((s) => s.name)).toEqual(["new", "other"]);
  });

  test("merges delta listings into the last full one", async () => {
    const path = join(dir, "t.jsonl");
    const att = (content: string, isInitial: boolean, names: string[]) =>
      JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content, isInitial, names } }) + "\n";
    writeFileSync(path, att("- a: A\n- b: B", true, ["a", "b"]) + att("- c (cc): C", false, ["c"]));
    const index = new SkillIndex(path);
    expect(await index.list()).toEqual([
      { name: "a", description: "A" },
      { name: "b", description: "B" },
      { name: "c", description: "(/cc) C" },
    ]);
    appendFileSync(path, att("- z: Z", true, ["z"]));
    expect((await index.list()).map((s) => s.name)).toEqual(["z"]);
  });

  test("a missing transcript gives no skills", async () => {
    expect(await new SkillIndex(join(dir, "missing.jsonl")).list()).toEqual([]);
  });
});
