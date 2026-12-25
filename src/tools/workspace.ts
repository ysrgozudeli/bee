import { realpathSync } from "node:fs";
import path from "node:path";
import { ToolError } from "./types.js";

/** Directories no tool should wander into when listing/searching. */
export const DEFAULT_IGNORES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  "out",
  ".venv",
  "venv",
  "__pycache__",
  ".idea",
  ".gradle",
  ".next",
  "coverage",
]);

/**
 * The sandbox root. Every path a tool touches goes through `resolve`, which rejects anything that escapes
 * the workspace (via `..`, absolute paths elsewhere, or symlinks pointing outside).
 */
export class Workspace {
  readonly root: string;

  constructor(root: string) {
    this.root = realpathSync(path.resolve(root));
  }

  resolve(p: string | undefined): string {
    const target = path.resolve(this.root, p ?? ".");
    if (!this.contains(target)) throw new ToolError(`path "${p}" is outside the workspace (${this.root})`);
    // Resolve symlinks on the deepest existing ancestor so a link can't smuggle us out.
    const real = realpathOfExistingAncestor(target);
    if (!this.contains(real)) throw new ToolError(`path "${p}" resolves outside the workspace via a symlink`);
    return target;
  }

  relative(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join("/") || ".";
  }

  private contains(abs: string): boolean {
    const rel = path.relative(this.root, abs);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  }
}

function realpathOfExistingAncestor(p: string): string {
  let current = p;
  const suffix: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...suffix);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return p;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}
