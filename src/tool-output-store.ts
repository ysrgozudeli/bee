import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Saved outputs older than this are deleted (Claude Code's default cleanup period is 30 days as well). */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Keeps the full output of tool calls that were too long to show the model, in
 * `~/.bee/projects/<folder>/tool-output/`, so the model can read or grep the part it needs. The workspace
 * lets read tools into this folder (`Workspace` read roots). Writes are best-effort: a failed save only
 * means the model sees the cut output without a file to look in.
 */
export class ToolOutputStore {
  private cleaned = false;

  constructor(readonly dir: string) {}

  /** Saves one output and returns its absolute path (forward slashes, usable in every shell), or undefined. */
  save(output: string, call: { id: string; name: string }): string | undefined {
    try {
      mkdirSync(this.dir, { recursive: true });
      if (!this.cleaned) this.removeOld();
      const id = call.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(-24) || "call";
      const file = path.join(this.dir, `${Date.now()}-${call.name.replace(/[^a-zA-Z0-9_-]/g, "")}-${id}.txt`);
      writeFileSync(file, output, "utf8");
      return file.split(path.sep).join("/");
    } catch {
      return undefined;
    }
  }

  /** Deletes outputs older than 30 days, once per store. */
  private removeOld(): void {
    this.cleaned = true;
    const cutoff = Date.now() - MAX_AGE_MS;
    for (const name of readdirSync(this.dir)) {
      const file = path.join(this.dir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
      } catch {
        // another bee may have removed it already
      }
    }
  }
}
