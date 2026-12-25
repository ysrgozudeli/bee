import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineTool, fail, ok } from "../types.js";
import { looksBinary } from "../util.js";
import { DEFAULT_IGNORES } from "../workspace.js";

const MAX_READ_LINES = 2000;
const MAX_LINE_CHARS = 2000;
/** Room kept free in the output budget for the "[Showing lines …]" note. */
const TRAILER_ROOM = 100;

export const readFileTool = defineTool({
  name: "read_file",
  description:
    "Read a text file from the workspace. Returns lines prefixed with line numbers. Long files are cut at " +
    `${MAX_READ_LINES} lines or the output size limit, whichever comes first; continue with offset. ` +
    "A file must be read before edit_file or write_file can change it.",
  kind: "read",
  schema: z.object({
    path: z.string().describe("File path, relative to the workspace root"),
    offset: z.number().int().min(1).optional().describe("1-based line to start at"),
    limit: z.number().int().min(1).max(MAX_READ_LINES).optional().describe("Max lines to return"),
  }),
  summarize: (a) => `read ${a.path}`,
  async execute(a, ctx) {
    const file = ctx.workspace.resolveRead(a.path);
    const buf = await readFile(file);
    if (looksBinary(buf)) return fail(`${a.path} looks like a binary file`);
    const lines = buf.toString("utf8").split(/\r?\n/);
    const start = (a.offset ?? 1) - 1;
    if (start >= lines.length) return fail(`offset ${a.offset} is past the end (${lines.length} lines)`);
    const last = Math.min(lines.length, start + (a.limit ?? MAX_READ_LINES));
    // Stop at a line boundary within the output budget (as pi does), rather than let the agent cut the
    // middle out of the file: the model then knows exactly where to continue.
    const budget = (ctx.maxOutputChars ?? Infinity) - TRAILER_ROOM;
    const out: string[] = [];
    let used = 0;
    let end = start;
    for (; end < last; end++) {
      const l = lines[end]!;
      const text = `${String(end + 1).padStart(5)}\t${l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) + "…" : l}`;
      if (out.length > 0 && used + text.length + 1 > budget) break;
      // A single line longer than the whole budget is cut, so a read always returns something.
      out.push(text.length > budget ? `${text.slice(0, Math.max(200, budget))}…` : text);
      used += text.length + 1;
    }
    const more =
      end < lines.length
        ? `\n[Showing lines ${start + 1}-${end} of ${lines.length}. Use offset=${end + 1} to continue.]`
        : "";
    await ctx.files.record(file);
    return ok(out.join("\n") + more);
  },
});

export const writeFileTool = defineTool({
  name: "write_file",
  description:
    "Create a new file or completely overwrite an existing one (read it first). Prefer edit_file for changes to existing files.",
  kind: "write",
  schema: z.object({
    path: z.string().describe("File path, relative to the workspace root"),
    content: z.string().describe("Full file content"),
  }),
  summarize: (a) => `write ${a.path} (${a.content.length} chars)`,
  async execute(a, ctx) {
    const file = ctx.workspace.resolve(a.path);
    if (existsSync(file)) {
      const refusal = await ctx.files.refusal(file, a.path, "overwrite");
      if (refusal) return fail(refusal);
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, a.content, "utf8");
    await ctx.files.record(file);
    return ok(`wrote ${a.content.split("\n").length} lines to ${a.path}`);
  },
});

export const editFileTool = defineTool({
  name: "edit_file",
  description:
    "Replace an exact string in a file. old_string must match the file exactly (including indentation) and be " +
    "unique unless replace_all is true. Include enough surrounding lines to make it unique. Read the file first.",
  kind: "write",
  schema: z.object({
    path: z.string(),
    old_string: z.string().min(1),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  }),
  summarize: (a) => `edit ${a.path}`,
  async execute(a, ctx) {
    const file = ctx.workspace.resolve(a.path);
    if (!existsSync(file)) return fail(`${a.path} does not exist; create it with write_file.`);
    const refusal = await ctx.files.refusal(file, a.path, "edit");
    if (refusal) return fail(refusal);
    const original = await readFile(file, "utf8");
    // Models often normalise CRLF to LF; match against LF and restore the file's line endings afterwards.
    const crlf = original.includes("\r\n");
    const text = crlf ? original.replace(/\r\n/g, "\n") : original;
    const oldS = a.old_string.replace(/\r\n/g, "\n");
    const newS = a.new_string.replace(/\r\n/g, "\n");

    const count = text.split(oldS).length - 1;
    if (count === 0)
      return fail(`old_string not found in ${a.path}. Read the file again and copy the text exactly.`);
    if (count > 1 && !a.replace_all) {
      return fail(`old_string occurs ${count} times in ${a.path}; add more context or set replace_all=true`);
    }
    let updated = a.replace_all ? text.split(oldS).join(newS) : text.replace(oldS, () => newS);
    if (crlf) updated = updated.replace(/\n/g, "\r\n");
    await writeFile(file, updated, "utf8");
    await ctx.files.record(file);
    return ok(
      `edited ${a.path} (${a.replace_all ? count : 1} replacement${count > 1 && a.replace_all ? "s" : ""})`,
    );
  },
});

export const listDirTool = defineTool({
  name: "list_dir",
  description:
    "List the entries of a directory (directories end with '/'). Skips .git, node_modules and build output.",
  kind: "read",
  schema: z.object({
    path: z.string().optional().describe("Directory, relative to the workspace root; default '.'"),
  }),
  summarize: (a) => `list ${a.path ?? "."}`,
  async execute(a, ctx) {
    const dir = ctx.workspace.resolveRead(a.path);
    const info = await stat(dir);
    if (!info.isDirectory()) return fail(`${a.path} is not a directory`);
    const entries = (await readdir(dir, { withFileTypes: true }))
      .filter((e) => !DEFAULT_IGNORES.has(e.name))
      .sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    return ok(entries.length ? entries.join("\n") : "(empty directory)");
  },
});
