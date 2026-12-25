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
 * The sandbox root. Every path a tool touches goes through `resolve` (or `resolveRead` for tools that only
 * read), which rejects anything that escapes the workspace (via `..`, absolute paths elsewhere, or symlinks
 * pointing outside).
 */
export class Workspace {
  readonly root: string;
  /** Directories outside the workspace that read tools may also use (e.g. saved tool output). */
  private readonly readRoots: string[];

  constructor(root: string, opts: { readRoots?: readonly string[] } = {}) {
    this.root = realpathSync(path.resolve(root));
    this.readRoots = (opts.readRoots ?? []).map((r) => path.resolve(r));
  }

  /** A path a tool may write (or read): inside the workspace only. */
  resolve(p: string | undefined): string {
    return this.check(p, [this.root]);
  }

  /** A path a read-only tool may use: inside the workspace or one of the extra read roots. */
  resolveRead(p: string | undefined): string {
    return this.check(p, [this.root, ...this.readRoots]);
  }

  relative(abs: string): string {
    const rel = path.relative(this.root, abs);
    // Outside the workspace (a read root): the absolute path, so the model can use it again.
    if (rel.startsWith("..") || path.isAbsolute(rel)) return abs.split(path.sep).join("/");
    return rel.split(path.sep).join("/") || ".";
  }

  private check(p: string | undefined, roots: readonly string[]): string {
    const target = path.resolve(this.root, p ?? ".");
    if (!roots.some((r) => contains(r, target)))
      throw new ToolError(`path "${p}" is outside the workspace (${this.root})`);
    // Resolve symlinks on the deepest existing ancestor so a link can't smuggle us out.
    const real = realpathOfExistingAncestor(target);
    if (!roots.some((r) => contains(realpathOfExistingAncestor(r), real)))
      throw new ToolError(`path "${p}" resolves outside the workspace via a symlink`);
    return target;
  }
}

function contains(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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
