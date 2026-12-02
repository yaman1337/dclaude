import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

export interface Skill {
  name: string;
  description: string;
}

const LISTING_MARK = '"type":"skill_listing"';
const ENTITY: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#39;": "'" };

/** Parses the `- name: description` / `- name (alias): description` lines of a skill_listing attachment. */
export function parseSkillListing(content: string): Skill[] {
  const skills: Skill[] = [];
  for (const raw of content.split("\n")) {
    const m = /^- (\S+?)(?: \(([^)]+)\))?(?::\s+(.*)|:?)$/.exec(raw.trim());
    if (!m?.[1]) continue;
    let description = (m[3] ?? "").replace(/&(?:lt|gt|amp|quot|#39);/g, (e) => ENTITY[e] ?? e).trim();
    if (m[2]) description = `(/${m[2]}) ${description}`.trim();
    skills.push({ name: m[1], description });
  }
  return skills;
}

/**
 * The skills a session can run, as Claude Code last listed them in its
 * transcript. Reads incrementally, so a large transcript is scanned once.
 */
export class SkillIndex {
  private scannedTo = 0;
  private partial = "";
  private decoder = new StringDecoder("utf8");
  private readonly skills = new Map<string, Skill>();

  constructor(private readonly transcriptPath: string) {}

  async list(): Promise<Skill[]> {
    await this.refresh();
    return [...this.skills.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private async refresh(): Promise<void> {
    let handle;
    try {
      handle = await open(this.transcriptPath, "r");
    } catch {
      return;
    }
    try {
      const { size } = await handle.stat();
      if (size < this.scannedTo) {
        this.scannedTo = 0;
        this.partial = "";
        this.decoder = new StringDecoder("utf8");
        this.skills.clear();
      }
      const chunk = 4 * 1024 * 1024;
      while (this.scannedTo < size) {
        const buf = Buffer.alloc(Math.min(chunk, size - this.scannedTo));
        const { bytesRead } = await handle.read(buf, 0, buf.length, this.scannedTo);
        if (bytesRead === 0) break;
        this.scannedTo += bytesRead;
        const lines = (this.partial + this.decoder.write(buf.subarray(0, bytesRead))).split("\n");
        this.partial = lines.pop() ?? "";
        for (const line of lines) this.consider(line);
      }
    } finally {
      await handle.close();
    }
  }

  private consider(line: string): void {
    if (!line.includes(LISTING_MARK)) return;
    try {
      const entry = JSON.parse(line) as {
        isSidechain?: boolean;
        attachment?: { type?: string; content?: unknown; isInitial?: unknown; names?: unknown };
      };
      const att = entry.attachment;
      if (entry.isSidechain === true || att?.type !== "skill_listing") return;
      // A full listing replaces what we had; a delta (isInitial: false) adds to it.
      if (att.isInitial !== false) this.skills.clear();
      const parsed = typeof att.content === "string" ? parseSkillListing(att.content) : [];
      const byName = new Map(parsed.map((sk) => [sk.name, sk]));
      const names = Array.isArray(att.names) ? att.names.filter((n): n is string => typeof n === "string") : [...byName.keys()];
      for (const name of names) this.skills.set(name, byName.get(name) ?? { name, description: "" });
    } catch {}
  }
}
