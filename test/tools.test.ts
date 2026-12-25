import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { editFileTool, readFileTool, writeFileTool } from "../src/tools/builtin/fs-tools.js";
import { globTool, grepTool } from "../src/tools/builtin/search-tools.js";
import { runCommandTool } from "../src/tools/builtin/shell-tool.js";
import { FileTracker } from "../src/tools/file-tracker.js";
import type { ToolContext } from "../src/tools/types.js";
import { globToRegExp } from "../src/tools/util.js";
import { Workspace } from "../src/tools/workspace.js";
import { tempDir } from "./helpers.js";

let dir: string;
let ctx: ToolContext;

beforeEach(() => {
  dir = tempDir();
  mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
  writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\nexport const b = 2;\n");
  writeFileSync(path.join(dir, "src", "deep", "c.ts"), "const needle = true;\n");
  writeFileSync(path.join(dir, "notes.md"), "# notes\n");
  ctx = {
    workspace: new Workspace(dir),
    signal: new AbortController().signal,
    commandTimeoutMs: 10_000,
    shell: true,
    files: new FileTracker(),
  };
});

describe("workspace sandbox", () => {
  it("rejects paths outside the workspace", () => {
    expect(() => ctx.workspace.resolve("../outside.txt")).toThrow(/outside the workspace/);
    expect(() => ctx.workspace.resolve(path.parse(dir).root + "etc/passwd")).toThrow(/outside/);
  });

  it("lets read tools, and only read tools, into the extra read roots", async () => {
    const saved = tempDir();
    writeFileSync(path.join(saved, "out.txt"), "first\nthe needle\nlast\n");
    const file = path.join(saved, "out.txt").split(path.sep).join("/");
    const workspace = new Workspace(dir, { readRoots: [saved] });
    const readCtx = { ...ctx, workspace };
    expect(() => workspace.resolve(file)).toThrow(/outside the workspace/);
    expect(workspace.resolveRead(file)).toBe(path.resolve(file));
    const r = await readFileTool.execute(readFileTool.parse({ path: file, offset: 2, limit: 1 }), readCtx);
    expect(r.output).toContain("2\tthe needle");
    // grep accepts a single file as its path
    const g = await grepTool.execute(grepTool.parse({ pattern: "needle", path: file }), readCtx);
    expect(g.output).toBe(`${file}:2: the needle`);
    const w = writeFileTool.execute(writeFileTool.parse({ path: file, content: "x" }), readCtx);
    await expect(w).rejects.toThrow(/outside the workspace/);
  });
});

describe("file tools", () => {
  it("reads with line numbers", async () => {
    const r = await readFileTool.execute(readFileTool.parse({ path: "src/a.ts" }), ctx);
    expect(r.output).toMatch(/1\texport const a = 1;/);
  });

  const read = (p: string) => readFileTool.execute(readFileTool.parse({ path: p }), ctx);

  it("stops at a line boundary within the output budget and says where to continue", async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1} ${"z".repeat(40)}`);
    writeFileSync(path.join(dir, "long.txt"), lines.join("\n"));
    const r = await readFileTool.execute(readFileTool.parse({ path: "long.txt" }), {
      ...ctx,
      maxOutputChars: 1000,
    });
    expect(r.output.length).toBeLessThanOrEqual(1000);
    const shown = r.output.split("\n").filter((l) => /^\s+\d+\t/.test(l));
    expect(shown.length).toBeGreaterThan(5);
    expect(shown.at(-1)).toBe(`${String(shown.length).padStart(5)}\t${lines[shown.length - 1]}`);
    expect(
      r.output.endsWith(
        `[Showing lines 1-${shown.length} of 100. Use offset=${shown.length + 1} to continue.]`,
      ),
    ).toBe(true);
    // without a budget, the line limit applies as before
    const ten = await readFileTool.execute(readFileTool.parse({ path: "long.txt", limit: 10 }), ctx);
    expect(ten.output).toContain("[Showing lines 1-10 of 100. Use offset=11 to continue.]");
  });

  it("cuts a single line longer than the budget instead of returning nothing", async () => {
    writeFileSync(path.join(dir, "min.js"), `${"m".repeat(1900)}\nnext`);
    const r = await readFileTool.execute(readFileTool.parse({ path: "min.js" }), {
      ...ctx,
      maxOutputChars: 600,
    });
    expect(r.output).toMatch(/^\s+1\tm+…\n\[Showing lines 1-1 of 2\. Use offset=2 to continue\.\]$/);
    expect(r.output.length).toBeLessThanOrEqual(600);
  });

  it("edits a unique string and refuses ambiguous ones", async () => {
    await read("src/a.ts");
    const ok = await editFileTool.execute(
      editFileTool.parse({ path: "src/a.ts", old_string: "a = 1", new_string: "a = 42" }),
      ctx,
    );
    expect(ok.isError).toBeFalsy();
    expect(readFileSync(path.join(dir, "src/a.ts"), "utf8")).toContain("a = 42");

    const bad = await editFileTool.execute(
      editFileTool.parse({ path: "src/a.ts", old_string: "export const", new_string: "let" }),
      ctx,
    );
    expect(bad.isError).toBe(true);
    expect(bad.output).toMatch(/occurs 2 times/);
  });

  it("preserves CRLF line endings when editing", async () => {
    writeFileSync(path.join(dir, "win.txt"), "one\r\ntwo\r\n");
    await read("win.txt");
    await editFileTool.execute(
      editFileTool.parse({ path: "win.txt", old_string: "one\ntwo", new_string: "uno\ndos" }),
      ctx,
    );
    expect(readFileSync(path.join(dir, "win.txt"), "utf8")).toBe("uno\r\ndos\r\n");
  });

  it("writes files, creating directories", async () => {
    await writeFileTool.execute(writeFileTool.parse({ path: "new/dir/x.txt", content: "hi" }), ctx);
    expect(readFileSync(path.join(dir, "new/dir/x.txt"), "utf8")).toBe("hi");
  });

  it("refuses to edit or overwrite a file the model has not read", async () => {
    const edit = await editFileTool.execute(
      editFileTool.parse({ path: "src/a.ts", old_string: "a = 1", new_string: "a = 2" }),
      ctx,
    );
    expect(edit.isError).toBe(true);
    expect(edit.output).toContain("Read src/a.ts with read_file before you edit it");
    const write = await writeFileTool.execute(
      writeFileTool.parse({ path: "notes.md", content: "gone" }),
      ctx,
    );
    expect(write.isError).toBe(true);
    expect(readFileSync(path.join(dir, "notes.md"), "utf8")).toBe("# notes\n"); // untouched

    await read("notes.md");
    const again = await writeFileTool.execute(writeFileTool.parse({ path: "notes.md", content: "new" }), ctx);
    expect(again.isError).toBeFalsy();
  });

  it("refuses when the file changed since the model read it", async () => {
    await read("src/a.ts");
    writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1; // the user was here\n");
    utimesSync(path.join(dir, "src/a.ts"), new Date(), new Date(Date.now() + 5000));
    const r = await editFileTool.execute(
      editFileTool.parse({ path: "src/a.ts", old_string: "a = 1", new_string: "a = 2" }),
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/changed since you last read it/);
    expect(readFileSync(path.join(dir, "src/a.ts"), "utf8")).toContain("the user was here");
  });

  it("lets the model keep editing what it wrote itself, without re-reading", async () => {
    await writeFileTool.execute(writeFileTool.parse({ path: "fresh.txt", content: "one" }), ctx);
    for (const [from, to] of [
      ["one", "two"],
      ["two", "three"],
    ]) {
      const r = await editFileTool.execute(
        editFileTool.parse({ path: "fresh.txt", old_string: from, new_string: to }),
        ctx,
      );
      expect(r.isError).toBeFalsy();
    }
    expect(readFileSync(path.join(dir, "fresh.txt"), "utf8")).toBe("three");
  });

  it("validates arguments with the zod schema", () => {
    expect(() => readFileTool.parse({ path: 42 })).toThrow();
  });

  it("exposes a JSON schema to the model", () => {
    expect(readFileTool.parameters).toMatchObject({ type: "object", required: ["path"] });
  });
});

describe("search tools", () => {
  it("globs recursively", async () => {
    const r = await globTool.execute(globTool.parse({ pattern: "**/*.ts" }), ctx);
    expect(r.output.split("\n").sort()).toEqual(["src/a.ts", "src/deep/c.ts"]);
  });

  it("greps contents", async () => {
    const r = await grepTool.execute(grepTool.parse({ pattern: "needle" }), ctx);
    expect(r.output).toBe("src/deep/c.ts:1: const needle = true;");
  });

  it("converts globs to regexes", () => {
    expect(globToRegExp("**/*.{ts,js}").test("a/b/c.js")).toBe(true);
    expect(globToRegExp("*.ts").test("a/b.ts")).toBe(false);
    expect(globToRegExp("src/**").test("src/x/y.ts")).toBe(true);
  });
});

describe("run_command", () => {
  it("captures output and exit code", async () => {
    const r = await runCommandTool.execute(
      runCommandTool.parse({ command: "node -e \"console.log('hi'); process.exit(3)\"" }),
      ctx,
    );
    expect(r.output).toContain("hi");
    expect(r.output).toContain("[exit code 3]");
    expect(r.isError).toBe(true);
  });

  it("kills commands that exceed the timeout", async () => {
    const r = await runCommandTool.execute(
      runCommandTool.parse({ command: 'node -e "setTimeout(()=>{}, 60000)"', timeout_seconds: 1 }),
      ctx,
    );
    expect(r.output).toMatch(/timeout/);
  }, 15_000);

  it("says a command was interrupted rather than reporting the kill's exit code", async () => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 500);
    const r = await runCommandTool.execute(
      runCommandTool.parse({ command: 'node -e "setTimeout(()=>{}, 60000)"' }),
      { ...ctx, signal: ctl.signal },
    );
    expect(r.isError).toBe(true);
    expect(r.output).toContain("[stopped: the user interrupted the command]");
    expect(r.output).not.toMatch(/exit code/);
  }, 15_000);
});
