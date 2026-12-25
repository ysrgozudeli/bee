import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { defineTool, fail, ok } from "../types.js";
import { globToRegExp, looksBinary, walkFiles } from "../util.js";

const MAX_GLOB_RESULTS = 200;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_FILE_BYTES = 1_000_000;

export const globTool = defineTool({
  name: "glob",
  description:
    "Find files by glob pattern, e.g. 'src/**/*.ts' or '**/*.{java,kt}'. Returns workspace-relative paths.",
  kind: "read",
  schema: z.object({
    pattern: z.string(),
    path: z.string().optional().describe("Directory to search in; default workspace root"),
  }),
  summarize: (a) => `glob ${a.pattern}`,
  async execute(a, ctx) {
    const base = ctx.workspace.resolveRead(a.path);
    const re = globToRegExp(a.pattern);
    const hits: string[] = [];
    for await (const file of walkFiles(base, ctx.signal)) {
      const rel = ctx.workspace.relative(file);
      const relToBase = rel.slice(a.path && a.path !== "." ? ctx.workspace.relative(base).length + 1 : 0);
      if (re.test(relToBase)) {
        hits.push(rel);
        if (hits.length >= MAX_GLOB_RESULTS) break;
      }
    }
    if (hits.length === 0) return ok("no files matched");
    return ok(
      hits.join("\n") + (hits.length >= MAX_GLOB_RESULTS ? `\n[stopped at ${MAX_GLOB_RESULTS} results]` : ""),
    );
  },
});

export const grepTool = defineTool({
  name: "grep",
  description:
    "Search file contents with a regular expression (JavaScript syntax). Returns path:line: text. " +
    "Narrow with `glob` (e.g. '**/*.ts') for speed.",
  kind: "read",
  schema: z.object({
    pattern: z.string(),
    path: z.string().optional(),
    glob: z.string().optional(),
    ignore_case: z.boolean().optional(),
  }),
  summarize: (a) => `grep /${a.pattern}/${a.glob ? ` in ${a.glob}` : ""}`,
  async execute(a, ctx) {
    let re: RegExp;
    try {
      re = new RegExp(a.pattern, a.ignore_case ? "i" : "");
    } catch (e) {
      return fail(`invalid regex: ${(e as Error).message}`);
    }
    const filter = a.glob ? globToRegExp(a.glob) : undefined;
    const base = ctx.workspace.resolveRead(a.path);
    const out: string[] = [];
    for await (const file of walkFiles(base, ctx.signal)) {
      const rel = ctx.workspace.relative(file);
      if (filter && !filter.test(rel)) continue;
      if ((await stat(file)).size > MAX_GREP_FILE_BYTES) continue;
      const buf = await readFile(file);
      if (looksBinary(buf)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i]!)) {
          out.push(`${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 300)}`);
          if (out.length >= MAX_GREP_MATCHES)
            return ok(out.join("\n") + `\n[stopped at ${MAX_GREP_MATCHES} matches]`);
        }
      }
    }
    return ok(out.length ? out.join("\n") : "no matches");
  },
});
