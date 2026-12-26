import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  findTrace,
  latestTrace,
  parseTrace,
  renderTraceHtml,
  traceHtmlFile,
} from "../src/telemetry/trace-view.js";
import { JsonlTracer } from "../src/telemetry/trace.js";
import { builtinTools } from "../src/tools/builtin/index.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { Agent } from "../src/agent/agent.js";
import { PermissionPolicy } from "../src/permissions/policy.js";
import { HeuristicClassifier } from "../src/routing/classifier.js";
import { ModelRouter } from "../src/routing/router.js";
import { RoutingSelector } from "../src/routing/routing-selector.js";
import { Workspace } from "../src/tools/workspace.js";
import { callTool, FakeProvider, model, say, tempDir } from "./helpers.js";

/** Runs two real turns through the agent with a tracer attached, like a short interactive session. */
async function recordSession(dir: string) {
  const p = new FakeProvider("fake", [
    say("Doing well, thanks! <b>How can I help?</b>"),
    callTool("read_file", { path: "notes.txt" }),
    say("The notes say: buy milk."),
  ]);
  writeFileSync(path.join(dir, "notes.txt"), "buy milk\n");
  const tools = new ToolRegistry();
  for (const t of builtinTools()) tools.register(t);
  const models = [model("m1", { provider: "fake" })];
  const agent = new Agent({
    settings: {
      maxIterations: 5,
      maxCostUsd: 1,
      toolOutputMaxChars: 10_000,
      commandTimeoutMs: 10_000,
      shell: true,
      compactAt: 0.75,
    },
    workspace: new Workspace(dir),
    providers: new Map([["fake", p]]),
    models,
    selector: new RoutingSelector(new HeuristicClassifier(), new ModelRouter(models), {
      latency: "normal",
      privacy: "local-only",
      budget: "low",
    }),
    tools,
    permissions: new PermissionPolicy({ mode: "auto", allowedCommands: [], deniedCommands: [] }),
  });
  const tracer = new JsonlTracer(path.join(dir, "traces"), "s1");
  agent.on(tracer.listener);
  await agent.run("how are you doing?");
  await agent.run("what is in notes.txt?");
  await tracer.close();
  return tracer.file;
}

describe("trace view", () => {
  it("shows each turn with the exact request, the response and the tool call", async () => {
    const file = await recordSession(tempDir());
    const { file: htmlFile, html } = traceHtmlFile(file);

    expect(htmlFile.endsWith("s1.html")).toBe(true);
    expect(html).toContain("2 turns · 3 model calls");
    expect(html).toContain("how are you doing?");
    expect(html).toContain("system prompt");
    expect(html).toContain("wants to call: read_file");
    expect(html).toContain("tool output</span> read_file");
    expect(html).toContain("buy milk");
    // model text is escaped, never rendered as HTML
    expect(html).toContain("&lt;b&gt;How can I help?&lt;/b&gt;");
    expect(html).not.toContain("<b>How can I help?</b>");
    expect(html).not.toContain("<script");
    // later requests repeat the conversation so far: that part is folded, new messages are marked
    expect(html).toContain("3 earlier messages");
    expect(html).toContain('class="badge new"');
  });

  it("skips torn lines and copes with traces from before payloads were recorded", () => {
    const lines = parseTrace(
      [
        JSON.stringify({ type: "turn_start", prompt: "hi" }),
        JSON.stringify({ type: "model_request", model: "m1", iteration: 1, estimatedTokens: 10 }),
        '{"type":"model_resp',
      ].join("\n"),
    );
    expect(lines).toHaveLength(2);
    expect(renderTraceHtml(lines)).toContain("Request not recorded");
  });

  it("finds the most recent non-empty trace in a folder", () => {
    const dir = tempDir();
    expect(latestTrace(dir)).toBeUndefined();
    const later = new Date(Date.now() + 10_000);
    writeFileSync(path.join(dir, "a.jsonl"), "{}\n");
    writeFileSync(path.join(dir, "b.jsonl"), "{}\n");
    writeFileSync(path.join(dir, "empty.jsonl"), ""); // a session that never ran a turn
    writeFileSync(path.join(dir, "c.html"), "");
    utimesSync(path.join(dir, "a.jsonl"), later, later);
    utimesSync(path.join(dir, "empty.jsonl"), later, new Date(Date.now() + 20_000));
    expect(latestTrace(dir)).toBe(path.join(dir, "a.jsonl"));
  });
  it("keeps one trace per conversation: a reset starts a new one, a resume appends to the old one", async () => {
    const dir = path.join(tempDir(), "traces");
    const turn = (prompt: string) => tracer.listener({ type: "turn_start", prompt } as never);
    const prompts = (id: string) =>
      parseTrace(readFileSync(path.join(dir, `${id}.jsonl`), "utf8")).map(
        (l) => (l as { prompt?: string }).prompt,
      );

    const tracer = new JsonlTracer(dir, "a");
    expect(existsSync(tracer.file)).toBe(false); // nothing written until the first event
    turn("first conversation");
    tracer.switchTo("b"); // /reset
    tracer.switchTo("c"); // /reset again, before any turn: leaves no empty file
    turn("second conversation");
    tracer.switchTo("a"); // /resume a
    turn("first conversation, resumed");
    await tracer.close();

    expect(tracer.file).toBe(path.join(dir, "a.jsonl"));
    expect(prompts("a")).toEqual(["first conversation", "first conversation, resumed"]);
    expect(prompts("c")).toEqual(["second conversation"]);
    expect(existsSync(path.join(dir, "b.jsonl"))).toBe(false);
  });

  it("finds a trace by session id or unique prefix", () => {
    const dir = tempDir();
    for (const id of [
      "2026-12-25T10-00-00-aaaaaa",
      "2026-12-25T11-00-00-bbbbbb",
      "2026-12-25T11-30-00-cccccc",
    ])
      writeFileSync(path.join(dir, `${id}.jsonl`), "{}\n");
    expect(findTrace(dir, "2026-12-25T10-00-00-aaaaaa")).toBe(
      path.join(dir, "2026-12-25T10-00-00-aaaaaa.jsonl"),
    );
    expect(findTrace(dir, "2026-12-25T10")).toBe(path.join(dir, "2026-12-25T10-00-00-aaaaaa.jsonl"));
    expect(() => findTrace(dir, "2026-12-25T11")).toThrow(/matches 2 traces/);
    expect(() => findTrace(dir, "nope")).toThrow(/no trace for "nope"/);
    expect(() => findTrace(path.join(dir, "missing"), "x")).toThrow(/no trace/);
  });
});

describe("cache breaks in the trace view", () => {
  it("shows the cause of a prompt-cache miss", () => {
    const html = renderTraceHtml([
      { type: "turn_start", prompt: "hi" },
      { type: "cache_break", model: "m1", droppedTokens: 18_000, cause: "server", idleMs: 420_000 },
      {
        type: "cache_break",
        model: "m1",
        droppedTokens: 9000,
        cause: "history",
        messageIndex: 6,
        role: "tool",
        idleMs: 5000,
      },
    ]);
    expect(html).toContain(
      "18000 fewer cached tokens · prefix unchanged: the server dropped it after 420.0 s",
    );
    expect(html).toContain("bee changed message 7 (tool)");
  });
});
