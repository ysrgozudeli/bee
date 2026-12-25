// Example bee plugin. Enable it in ~/.bee/config.json:
//   "plugins": ["D:/STARTUP/bee/examples/plugins/audit-and-guard.mjs"]
//
// A plugin can (1) add tools, (2) observe every agent event, (3) veto tool calls before they run.
import { appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const AUDIT_LOG = path.join(os.homedir(), ".bee", "audit.log");

/** @type {import("bee").BeePlugin} */
export default {
  name: "audit-and-guard",

  // (1) A tool. Plain JSON Schema here; TypeScript plugins can use bee's defineTool() with zod instead.
  tools: () => [
    {
      name: "word_count",
      description: "Count lines, words and characters of a text file in the workspace.",
      kind: "read",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      parse: (raw) => {
        if (typeof raw?.path !== "string") throw new Error("path must be a string");
        return raw;
      },
      summarize: (a) => `word_count ${a.path}`,
      async execute(args, ctx) {
        const { readFile } = await import("node:fs/promises");
        const text = await readFile(ctx.workspace.resolve(args.path), "utf8");
        return {
          output: `${text.split("\n").length} lines, ${text.split(/\s+/).filter(Boolean).length} words, ${text.length} chars`,
        };
      },
    },
  ],

  // (2) Observe: append every tool execution to an audit log.
  onEvent(event) {
    if (event.type === "tool_start")
      appendFileSync(AUDIT_LOG, `${new Date().toISOString()} ${event.summary}\n`);
  },

  // (3) Guard: never let the agent touch lock files.
  beforeToolCall(call) {
    const p = String(call.arguments.path ?? "");
    if (
      (call.name === "edit_file" || call.name === "write_file") &&
      /(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(p)
    ) {
      return "lock files are generated; change package.json and run the package manager instead";
    }
    return undefined;
  },
};
