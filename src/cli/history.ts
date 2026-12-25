import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Prompts typed in the REPL, persisted across sessions so ↑/↓ reach earlier sessions too.
 *
 * Stored as JSON lines (one string per line, oldest first) so multi-line prompts survive. Only real prompts
 * and slash commands are recorded: answers to permission questions ("y", "n") never are. Writing is
 * best-effort: a read-only home directory must never break the REPL.
 */
export class PromptHistory {
  private entries: string[] = [];

  constructor(
    readonly file: string,
    private readonly limit = 1000,
  ) {
    this.entries = this.load();
  }

  /** Newest first: the order readline's `history` option expects. Multi-line prompts appear as one line. */
  forReadline(): string[] {
    return [...this.entries].reverse().map((e) => e.replace(/\n/g, " "));
  }

  /** Oldest first. */
  list(): readonly string[] {
    return this.entries;
  }

  add(prompt: string): void {
    const p = prompt.trimEnd();
    if (!p.trim() || this.entries.at(-1) === p) return;
    this.entries.push(p);
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      if (this.entries.length > this.limit * 1.2) {
        // Rewrite occasionally instead of on every add, so the file stays bounded without constant rewrites.
        this.entries = this.entries.slice(-this.limit);
        writeFileSync(this.file, this.entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
      } else {
        appendFileSync(this.file, JSON.stringify(p) + "\n");
      }
    } catch {
      // best-effort
    }
  }

  private load(): string[] {
    if (!existsSync(this.file)) return [];
    try {
      const out: string[] = [];
      for (const line of readFileSync(this.file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const v: unknown = JSON.parse(line);
          if (typeof v === "string" && v.trim()) out.push(v);
        } catch {
          // skip a corrupt line, keep the rest
        }
      }
      return out.slice(-this.limit);
    } catch {
      return [];
    }
  }
}
