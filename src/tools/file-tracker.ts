import { stat } from "node:fs/promises";

interface Stamp {
  mtimeMs: number;
  size: number;
}

/**
 * Which files the model has seen, and in what state: recorded when it reads a file and after bee writes one.
 * `edit_file` and `write_file` (on an existing file) refuse to touch a file the model never read, or one that
 * changed since (you edited it, a formatter or `git checkout` ran): writing then would silently overwrite
 * changes the model knows nothing about. One tracker per conversation; cleared when the conversation is.
 */
export class FileTracker {
  private readonly seen = new Map<string, Stamp>();

  /** Remember `file` (absolute) as the model now knows it. */
  async record(file: string): Promise<void> {
    const s = await stat(file);
    this.seen.set(key(file), { mtimeMs: s.mtimeMs, size: s.size });
  }

  /**
   * Why the model may not change existing file `file` now, written for the model, or undefined if it may.
   * `shown` is the path as the model wrote it; `verb` is "edit" or "overwrite".
   */
  async refusal(file: string, shown: string, verb: "edit" | "overwrite"): Promise<string | undefined> {
    const known = this.seen.get(key(file));
    if (!known) return `Read ${shown} with read_file before you ${verb} it.`;
    const now = await stat(file);
    if (now.mtimeMs !== known.mtimeMs || now.size !== known.size)
      return (
        `${shown} changed since you last read it (the user, a command or another program modified it). ` +
        `Read it again before you ${verb} it, so those changes are not lost.`
      );
    return undefined;
  }

  clear(): void {
    this.seen.clear();
  }
}

/** Windows paths are case-insensitive: `SRC/a.ts` and `src/a.ts` are the same file. */
const key = (file: string) => (process.platform === "win32" ? file.toLowerCase() : file);
