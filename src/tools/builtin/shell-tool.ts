import { spawn } from "node:child_process";
import { z } from "zod";
import { defineTool, ok, fail } from "../types.js";
import { truncateMiddle } from "../util.js";

/**
 * Output kept in memory. What the model sees is cut later by the agent to its per-model limit, and the full
 * output is saved to a file it can read, so keep far more than that (only a runaway command hits this).
 */
const MAX_KEPT_CHARS = 1_000_000;

export const runCommandTool = defineTool({
  name: "run_command",
  description:
    "Run a shell command in the workspace root and return its combined stdout/stderr and exit code. " +
    "Use it to build, run tests, and use git. Avoid interactive commands and long-running servers.",
  kind: "execute",
  schema: z.object({
    command: z.string(),
    timeout_seconds: z.number().int().min(1).max(1800).optional(),
  }),
  summarize: (a) => `$ ${a.command}`,
  execute(a, ctx) {
    const timeoutMs = (a.timeout_seconds ?? 0) * 1000 || ctx.commandTimeoutMs;
    return new Promise((resolve) => {
      const child = spawn(a.command, {
        cwd: ctx.workspace.root,
        shell: ctx.shell,
        env: { ...process.env, CI: "1", NO_COLOR: "1", GIT_PAGER: "cat", PAGER: "cat" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        // POSIX: its own process group, so a kill reaches what the shell started, not just the shell.
        detached: process.platform !== "win32",
      });
      let output = "";
      const append = (d: Buffer) => {
        output += d.toString("utf8");
        if (output.length > MAX_KEPT_CHARS * 2) output = truncateMiddle(output, MAX_KEPT_CHARS);
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);

      let timedOut = false;
      const kill = () => {
        if (child.pid === undefined || child.exitCode !== null) return;
        if (process.platform === "win32")
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        else {
          // Killing only the shell leaves its children holding the output pipe open: the tool would
          // never return. A negative pid signals the whole process group.
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      const onAbort = () => kill();
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err) => {
        clearTimeout(timer);
        resolve(fail(`failed to start: ${err.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        const body = output.trimEnd() || "(no output)";
        if (timedOut) resolve(fail(`${body}\n[killed after ${timeoutMs / 1000}s timeout]`));
        // Killing reports a meaningless exit code (null, or 1 on Windows): say what really happened.
        else if (ctx.signal.aborted) resolve(fail(`${body}\n[stopped: the user interrupted the command]`));
        else if (code === 0) resolve(ok(`${body}\n[exit code 0]`));
        else resolve(fail(`${body}\n[exit code ${code}]`));
      });
    });
  },
});
