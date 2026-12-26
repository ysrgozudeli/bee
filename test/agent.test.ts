import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, type AgentSettings } from "../src/agent/agent.js";
import { DefaultCompaction, type CompactionStrategy } from "../src/agent/context.js";
import type { AgentEvent } from "../src/agent/events.js";
import type { SaveToolOutput } from "../src/agent/tool-results.js";
import { LlmError } from "../src/llm/errors.js";
import type { LlmProvider } from "../src/llm/types.js";
import { PermissionPolicy, type PermissionMode, type Prompter } from "../src/permissions/policy.js";
import { HeuristicClassifier } from "../src/routing/classifier.js";
import { ModelRouter } from "../src/routing/router.js";
import { RoutingSelector, type RoutingDefaults } from "../src/routing/routing-selector.js";
import type { ModelProfile } from "../src/routing/types.js";
import { builtinTools } from "../src/tools/builtin/index.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { Workspace } from "../src/tools/workspace.js";
import { callTool, FakeProvider, model, say, tempDir } from "./helpers.js";

function setup(opts: {
  providers: LlmProvider[];
  models?: ModelProfile[];
  mode?: PermissionMode;
  settings?: Partial<AgentSettings>;
  routing?: RoutingDefaults;
  prompter?: Prompter;
  compaction?: CompactionStrategy;
  saveToolOutput?: SaveToolOutput;
}) {
  const dir = tempDir();
  writeFileSync(path.join(dir, "hello.txt"), "hello world\n");
  const tools = new ToolRegistry();
  for (const t of builtinTools()) tools.register(t);
  const models = opts.models ?? [model("m1", { provider: opts.providers[0]!.id })];
  const events: AgentEvent[] = [];
  const agent = new Agent({
    settings: {
      maxIterations: 10,
      maxCostUsd: 1,
      toolOutputMaxChars: 10_000,
      commandTimeoutMs: 10_000,
      shell: true,
      compactAt: 0.75,
      ...opts.settings,
    },
    workspace: new Workspace(dir),
    providers: new Map(opts.providers.map((p) => [p.id, p])),
    models,
    selector: new RoutingSelector(
      new HeuristicClassifier(),
      new ModelRouter(models),
      opts.routing ?? { latency: "normal", privacy: "local-only", budget: "low" },
    ),
    tools,
    permissions: new PermissionPolicy(
      { mode: opts.mode ?? "auto", allowedCommands: [], deniedCommands: [] },
      opts.prompter,
    ),
    ...(opts.compaction ? { compaction: opts.compaction } : {}),
    ...(opts.saveToolOutput ? { saveToolOutput: opts.saveToolOutput } : {}),
  });
  agent.on((e) => events.push(e));
  return { agent, dir, events };
}

describe("Agent loop", () => {
  it("runs a tool and feeds the result back to the model", async () => {
    const p = new FakeProvider("fake", [
      callTool("read_file", { path: "hello.txt" }),
      say("It says hello world."),
    ]);
    const { agent } = setup({ providers: [p] });
    const r = await agent.run("what is in hello.txt?");

    expect(r.stopReason).toBe("done");
    expect(r.text).toBe("It says hello world.");
    expect(r.iterations).toBe(2);
    const second = p.requests[1]!.messages;
    expect(second.at(-1)).toMatchObject({ role: "tool", toolName: "read_file", isError: false });
    expect(second.at(-1)?.content).toContain("hello world");
    expect(second[0]?.role).toBe("system");
  });

  it("denies writes in read-only mode and tells the model", async () => {
    const p = new FakeProvider("fake", [
      callTool("write_file", { path: "x.txt", content: "x" }),
      say("ok, I won't."),
    ]);
    const { agent, events } = setup({ providers: [p], mode: "read-only" });
    await agent.run("create x.txt");
    expect(events.some((e) => e.type === "tool_denied")).toBe(true);
    expect(p.requests[1]!.messages.at(-1)?.content).toMatch(/Permission denied/);
  });

  it("returns validation errors to the model instead of crashing", async () => {
    const p = new FakeProvider("fake", [callTool("read_file", { file: "hello.txt" }), say("sorry")]);
    const { agent } = setup({ providers: [p] });
    await agent.run("read it");
    expect(p.requests[1]!.messages.at(-1)).toMatchObject({ role: "tool", isError: true });
    expect(p.requests[1]!.messages.at(-1)?.content).toMatch(/Invalid arguments/);
  });

  it("falls back to the next ranked model when a provider fails", async () => {
    const down = new FakeProvider("down", [
      new LlmError("connection refused", { provider: "down", retryable: true }),
    ]);
    const up = new FakeProvider("up", [say("answered by backup")]);
    const models = [
      model("primary", {
        provider: "down",
        skills: { general: 4, coding: 4, reasoning: 4, architecture: 4 },
      }),
      model("backup", { provider: "up", skills: { general: 2, coding: 2, reasoning: 2, architecture: 2 } }),
    ];
    const { agent, events } = setup({ providers: [down, up], models, settings: { model: "auto" } });
    const r = await agent.run("explain this");
    expect(r.text).toBe("answered by backup");
    expect(r.modelsUsed).toEqual(["primary", "backup"]);
    expect(events.find((e) => e.type === "reroute")).toMatchObject({ from: "primary", to: "backup" });
  });

  it("parses tool calls from text for text-mode models", async () => {
    const p = new FakeProvider("fake", [
      say('```json\n{"name": "read_file", "arguments": {"path": "hello.txt"}}\n```'),
      say(
        '```json\n{"name": "edit_file", "arguments": {"path": "hello.txt", "old_string": "world", "new_string": "bee"}}\n```',
      ),
      say("done"),
    ]);
    const { agent, dir } = setup({
      providers: [p],
      models: [model("coder", { provider: "fake", toolCalling: "text" })],
    });
    await agent.run("change world to bee in hello.txt");
    expect(readFileSync(path.join(dir, "hello.txt"), "utf8")).toBe("hello bee\n");
    expect(p.requests[0]!.messages[0]!.content).toMatch(/# Calling tools/);
  });

  it("stops when the session cost limit is exceeded", async () => {
    const p = new FakeProvider("fake", [
      { ...callTool("list_dir", {}), usage: { inputTokens: 1_000_000, outputTokens: 0 } },
      say("never reached"),
    ]);
    const { agent } = setup({
      providers: [p],
      models: [model("pricey", { provider: "fake", inputCostPerMTok: 5 })],
      settings: { maxCostUsd: 1 },
    });
    const r = await agent.run("list files");
    expect(r.stopReason).toBe("budget");
    expect(r.costUsd).toBeCloseTo(5);
  });

  it("saves output too long for the model and gives it the file; read_file stays within the limit", async () => {
    const lines = Array.from({ length: 600 }, (_, i) => `row ${i} ${"q".repeat(20)}`).join("\n");
    const p = new FakeProvider("fake", [
      callTool("run_command", { command: "node -e \"console.log('v'.repeat(30000))\"" }, "c"),
      callTool("write_file", { path: "rows.txt", content: lines }, "w"),
      callTool("read_file", { path: "rows.txt" }, "r"),
      say("done"),
    ]);
    const saved: { name: string; length: number }[] = [];
    const { agent } = setup({
      providers: [p],
      // usable window 19,500 tokens → a tool result may take ~10,200 chars
      models: [model("small", { provider: "fake", contextWindow: 20_000, maxOutputTokens: 500 })],
      saveToolOutput: (output, call) => {
        saved.push({ name: call.name, length: output.length });
        return "/saved/out.txt";
      },
    });
    await agent.run("go");
    const results = p.requests.at(-1)!.messages.filter((m) => m.role === "tool");
    expect(saved).toEqual([{ name: "run_command", length: expect.any(Number) }]);
    expect(saved[0]!.length).toBeGreaterThan(30_000);
    expect(results[0]!.content).toContain("Full output saved to /saved/out.txt.");
    expect(results[0]!.content.length).toBeLessThanOrEqual(10_300);
    // read_file stopped at a line boundary instead of being cut (and saved) by the agent
    expect(results[2]!.content).toMatch(/\[Showing lines 1-\d+ of 600\. Use offset=\d+ to continue\.\]$/);
    expect(results[2]!.content.length).toBeLessThanOrEqual(10_300);
  });

  it("compacts old tool output when the context fills up", async () => {
    const big = ("x".repeat(99) + "\n").repeat(200);
    const script = [
      callTool("write_file", { path: "big.txt", content: big }, "w"),
      callTool("read_file", { path: "big.txt", limit: 200 }, "r1"),
      callTool("read_file", { path: "big.txt", limit: 199 }, "r2"),
      callTool("read_file", { path: "big.txt", limit: 198 }, "r3"),
      callTool("read_file", { path: "big.txt", limit: 197 }, "r4"),
      say("done"),
    ];
    const p = new FakeProvider("fake", script);
    const { agent, events } = setup({
      providers: [p],
      models: [model("tiny", { provider: "fake", contextWindow: 20_000, maxOutputTokens: 500 })],
      compaction: new DefaultCompaction(),
    });
    const r = await agent.run("read big.txt several times");
    expect(r.stopReason).toBe("done");
    const compaction = events.find((e) => e.type === "compaction");
    expect(compaction).toBeDefined();
    if (compaction?.type === "compaction")
      expect(compaction.afterTokens).toBeLessThan(compaction.beforeTokens);
    const last = p.requests.at(-1)!.messages;
    // Clearing old outputs and the 20k-char write_file content is enough: nothing has to be dropped.
    expect(last[1]).toMatchObject({ role: "user" });
    expect(last[1]!.content).toContain("read big.txt several times");
    expect(last[1]!.content).not.toContain("earlier messages were removed");
    const write = last.flatMap((m) => (m.role === "assistant" ? m.toolCalls : [])).find((c) => c.id === "w");
    expect(write?.arguments).toEqual({ path: "big.txt" });
    const writeResult = last.find((m) => m.role === "tool" && m.toolCallId === "w");
    expect(writeResult?.content).toContain("[content not kept in history: 201 lines.");
  });

  it("stops when the model repeats the same call (loop guard)", async () => {
    const p = new FakeProvider(
      "fake",
      Array.from({ length: 10 }, (_, i) => callTool("read_file", { path: "hello.txt" }, `r${i}`)),
    );
    const { agent } = setup({ providers: [p] });
    const r = await agent.run("read hello.txt");
    expect(r.stopReason).toBe("loop");
    // 3rd identical call is answered with a warning instead of being executed
    expect(p.requests[3]!.messages.at(-1)?.content).toMatch(/already called read_file/);
  });

  it("sends text-mode models plain messages instead of tool roles", async () => {
    const p = new FakeProvider("fake", [
      say('```json\n{"name": "list_dir", "arguments": {}}\n```'),
      say("two files"),
    ]);
    const { agent } = setup({
      providers: [p],
      models: [model("coder", { provider: "fake", toolCalling: "text" })],
    });
    await agent.run("list files");
    const second = p.requests[1]!;
    expect(second.tools).toEqual([]);
    expect(second.messages.some((m) => m.role === "tool")).toBe(false);
    expect(second.messages.at(-1)).toMatchObject({ role: "user" });
    expect(second.messages.at(-1)!.content).toMatch(/^Result of list_dir/);
  });

  it("stops after maxIterations", async () => {
    const p = new FakeProvider(
      "fake",
      Array.from({ length: 5 }, (_, i) =>
        callTool("read_file", { path: "hello.txt", limit: i + 1 }, `l${i}`),
      ),
    );
    const { agent } = setup({ providers: [p], settings: { maxIterations: 3 } });
    const r = await agent.run("loop forever");
    expect(r.stopReason).toBe("max_iterations");
  });
});

const strong = { general: 4, coding: 4, reasoning: 4, architecture: 4 };
const weak = { general: 2, coding: 2, reasoning: 2, architecture: 2 };

describe("model selection", () => {
  it("uses the configured model and never calls the router", async () => {
    const p = new FakeProvider("fake", [say("hi")]);
    const models = [
      model("best", { provider: "fake", skills: strong }),
      model("mine", { provider: "fake", skills: weak }),
    ];
    const { agent, events } = setup({ providers: [p], models, settings: { model: "mine" } });
    const r = await agent.run("explain this");
    expect(r.modelsUsed).toEqual(["mine"]);
    expect(r.selection).toMatchObject({ selected: "mine", fallbacks: [] });
    expect(r.selection?.decision).toBeUndefined();
    expect(events.find((e) => e.type === "route")).toMatchObject({ selection: { selected: "mine" } });
    expect(p.requests[0]!.effort).toBeUndefined();
  });

  it("defaults to the first enabled model whose provider is up", async () => {
    const down = new FakeProvider("down", []);
    down.isAvailable = async () => false;
    const up = new FakeProvider("up", [say("hi")]);
    const models = [
      model("off", { provider: "up", enabled: false }),
      model("unreachable", { provider: "down" }),
      model("works", { provider: "up" }),
    ];
    const { agent } = setup({ providers: [down, up], models });
    await agent.refreshAvailability();
    expect(agent.selectedModel()).toBe("works");
    expect((await agent.run("hello")).modelsUsed).toEqual(["works"]);
  });

  it("a fixed model does not wait on re-probing providers that are down", async () => {
    const down = new FakeProvider("down", []);
    let probes = 0;
    down.isAvailable = async () => {
      probes++;
      return false;
    };
    const up = new FakeProvider("up", [say("hi")]);
    const models = [model("unreachable", { provider: "down" }), model("mine", { provider: "up" })];
    const { agent, events } = setup({ providers: [down, up], models, settings: { model: "mine" } });
    await agent.refreshAvailability();
    expect(probes).toBe(1);
    await agent.run("hello");
    expect(probes).toBe(1);
    expect(events.find((e) => e.type === "turn_start")).toMatchObject({ model: "mine" });
  });

  it("probeInBackground returns at once, and a turn waits for it to finish", async () => {
    let release!: () => void;
    const down = new FakeProvider("down", []);
    down.isAvailable = () => new Promise<boolean>((r) => (release = () => r(false)));
    const up = new FakeProvider("up", [say("hi")]);
    const models = [model("unreachable", { provider: "down" }), model("works", { provider: "up" })];
    const { agent } = setup({ providers: [down, up], models });
    agent.probeInBackground(); // does not block
    expect(agent.selectedModel()).toBe("unreachable"); // nothing known yet
    const turn = agent.run("hello");
    release();
    expect((await turn).modelsUsed).toEqual(["works"]);
  });

  it("prefers native tool calling, then coding skill, for the automatic default", async () => {
    const p = new FakeProvider("fake", []);
    const models = [
      model("tiny-text", { provider: "fake", toolCalling: "text", skills: { ...weak, coding: 5 } }),
      model("small", { provider: "fake", skills: weak }),
      model("big", { provider: "fake", skills: strong }),
    ];
    const { agent } = setup({ providers: [p], models });
    expect(agent.selectedModel()).toBe("big");
  });

  it("setModel changes the session model, and undefined goes back to the automatic choice", () => {
    const p = new FakeProvider("fake", []);
    const models = [model("a", { provider: "fake", skills: strong }), model("b", { provider: "fake" })];
    const { agent } = setup({ providers: [p], models, settings: { model: "b" } });
    expect(agent.selectedModel()).toBe("b");
    agent.setModel("auto");
    expect(agent.selectedModel()).toBe("auto");
    agent.setModel(undefined);
    expect(agent.selectedModel()).toBe("a");
  });

  it("does not fall back to another model when a fixed model fails", async () => {
    const down = new FakeProvider("down", [
      new LlmError("connection refused", { provider: "down", retryable: true }),
    ]);
    const up = new FakeProvider("up", [say("should not be used")]);
    const models = [model("mine", { provider: "down" }), model("other", { provider: "up" })];
    const { agent } = setup({ providers: [down, up], models, settings: { model: "mine" } });
    const r = await agent.run("hello");
    expect(r.stopReason).toBe("error");
    expect(up.requests).toHaveLength(0);
  });

  it("a per-turn model overrides the session model", async () => {
    const p = new FakeProvider("fake", [say("hi")]);
    const models = [model("a", { provider: "fake" }), model("b", { provider: "fake" })];
    const { agent } = setup({ providers: [p], models, settings: { model: "a" } });
    expect((await agent.run("hello", { model: "b" })).modelsUsed).toEqual(["b"]);
  });

  it("fails the turn with a clear message for an unknown model", async () => {
    const p = new FakeProvider("fake", []);
    const { agent } = setup({ providers: [p], settings: { model: "nope" } });
    const r = await agent.run("hello");
    expect(r.stopReason).toBe("error");
    expect(r.text).toMatch(/unknown model "nope".*m1, auto/);
  });

  it('"auto" lets the router pick, with effort from the task', async () => {
    const p = new FakeProvider("fake", [say("hi")]);
    const models = [
      model("weak", { provider: "fake", skills: weak }),
      model("strong", { provider: "fake", skills: strong, supportsEffort: true }),
    ];
    const { agent } = setup({ providers: [p], models, settings: { model: "auto" } });
    const r = await agent.run("explain this");
    expect(r.selection).toMatchObject({ selected: "auto", model: { name: "strong" } });
    expect(r.selection?.decision).toBeDefined();
    expect(p.requests[0]!.effort).toBeDefined();
  });
});

describe("sticky routing", () => {
  it("passes the model that answered last turn to the router, and forgets it on reset", async () => {
    const p = new FakeProvider("fake", [say("first")]);
    const { agent } = setup({ providers: [p], settings: { model: "auto" } });
    expect((await agent.plan("explain this")).decision?.continuity).toBeUndefined();
    await agent.run("explain this");
    expect((await agent.plan("explain this")).decision?.continuity).toMatchObject({
      previous: "m1",
      kept: true,
    });
    expect(agent.lastModel).toBe("m1");
    agent.reset();
    expect((await agent.plan("explain this")).decision?.continuity).toBeUndefined();
  });

  it("remembers the fallback model when the chosen one failed", async () => {
    const down = new FakeProvider("down", [
      new LlmError("connection refused", { provider: "down", retryable: true }),
    ]);
    const up = new FakeProvider("up", [say("answered by backup")]);
    const models = [
      model("primary", { provider: "down", skills: strong }),
      model("backup", { provider: "up", skills: weak }),
    ];
    const { agent } = setup({ providers: [down, up], models, settings: { model: "auto" } });
    await agent.run("explain this");
    expect((await agent.plan("explain this")).decision?.continuity?.previous).toBe("backup");
  });
});

describe("context reset", () => {
  it("drops the conversation but keeps session totals", async () => {
    const p = new FakeProvider("fake", [say("first"), say("fresh start")]);
    const { agent } = setup({ providers: [p] });
    await agent.run("remember the number 42");
    expect(agent.contextTokens).toBeGreaterThan(0);
    const spent = agent.totals.usage.inputTokens;

    agent.reset();
    expect(agent.contextTokens).toBe(0);
    expect(agent.messages).toHaveLength(0);
    expect(agent.totals.usage.inputTokens).toBe(spent);

    await agent.run("what number?");
    const sent = p.requests[1]!.messages.map((m) => m.content).join("\n");
    expect(sent).not.toContain("42");
  });

  it("restores a saved conversation and continues it", async () => {
    const p = new FakeProvider("fake", [say("it was 42")]);
    const { agent } = setup({ providers: [p] });
    agent.restore([
      { role: "user", content: "remember the number 42" },
      { role: "assistant", content: "ok", toolCalls: [] },
    ]);
    expect(agent.messages).toHaveLength(2);
    await agent.run("what number?");
    const sent = p.requests[0]!.messages.map((m) => m.content).join("\n");
    expect(sent).toContain("remember the number 42");
    expect(agent.messages).toHaveLength(4);
  });
});

describe("context breakdown (/context)", () => {
  it("splits the next request into system prompt, tools and conversation against the window", async () => {
    const p = new FakeProvider("fake", [say("hello")]);
    const { agent } = setup({ providers: [p], settings: { model: "m1" } });
    await agent.run("hi");

    const b = agent.contextBreakdown();
    expect(b.model).toBe("m1");
    expect(b.contextWindow).toBe(32_000);
    expect(b.systemTokens).toBeGreaterThan(0);
    expect(b.toolTokens).toBeGreaterThan(0);
    expect(b.historyTokens).toBeGreaterThan(0);
    expect(b.totalTokens).toBe(b.systemTokens + b.toolTokens + b.historyTokens);
    expect(b.messageCount).toBe(2); // user + assistant
    expect(b.toolCount).toBeGreaterThan(0);
    expect(b.compactTarget).toBe(Math.floor(32_000 * 0.75) - 1000);
  });

  it("resolves auto to the model that answered last", async () => {
    const p = new FakeProvider("fake", [say("done")]);
    const models = [model("m1"), model("m2")];
    const { agent } = setup({ providers: [p], models, settings: { model: "auto" } });
    await agent.run("hi");
    expect(agent.contextBreakdown().model).toBe("m1");
    expect(agent.contextBreakdown("auto").model).toBe("m1");
  });

  it("reports no window when nothing is selected", () => {
    const p = new FakeProvider("fake", []);
    const { agent } = setup({ providers: [p], models: [] });
    const b = agent.contextBreakdown();
    expect(b.model).toBe("(none)");
    expect(b.contextWindow).toBe(0);
    expect(b.compactTarget).toBe(0);
    // The system prompt and tools still cost tokens; only the window is unknown.
    expect(b.totalTokens).toBe(b.systemTokens + b.toolTokens + b.historyTokens);
    expect(b.systemTokens).toBeGreaterThan(0);
  });
});

describe("tracing and interrupts", () => {
  it("puts the exact request and the full response in the model events", async () => {
    const p = new FakeProvider("fake", [callTool("read_file", { path: "hello.txt" }), say("done")]);
    const { agent, events } = setup({ providers: [p] });
    await agent.run("read hello.txt");

    const requests = events.filter((e) => e.type === "model_request");
    const responses = events.filter((e) => e.type === "model_response");
    expect(requests).toHaveLength(2);
    expect(requests[1]!.request.messages).toEqual(p.requests[1]!.messages);
    expect(requests[1]!.request.messages[0]!.role).toBe("system");
    expect(requests[1]!.request.tools.map((t) => t.name)).toContain("read_file");
    expect(responses[0]!.response.message.toolCalls[0]!.name).toBe("read_file");
    expect(responses[1]!.response.message.content).toBe("done");
  });

  it("ends the turn when interrupted while a permission question is open", async () => {
    const ctl = new AbortController();
    const prompter: Prompter = {
      ask: (req) =>
        new Promise((_, reject) => {
          req.signal?.addEventListener("abort", () => reject(req.signal?.reason));
          ctl.abort(new Error("interrupted")); // the user presses Ctrl+C at the question
        }),
    };
    const p = new FakeProvider("fake", [callTool("write_file", { path: "x.txt", content: "x" }), say("no")]);
    const { agent } = setup({ providers: [p], mode: "ask", prompter });
    const r = await agent.run("write x.txt", { signal: ctl.signal });

    expect(r.stopReason).toBe("aborted");
    expect(p.requests).toHaveLength(1);
  });

  it("records the calls an interrupt skipped, so the next turn's request is valid", async () => {
    const ctl = new AbortController();
    const prompter: Prompter = {
      ask: async () => {
        ctl.abort(new Error("interrupted")); // Ctrl+C right after answering the first question
        return "yes";
      },
    };
    const twoWrites = {
      message: {
        role: "assistant" as const,
        content: "",
        toolCalls: [
          { id: "w1", name: "write_file", arguments: { path: "a.txt", content: "a" } },
          { id: "w2", name: "write_file", arguments: { path: "b.txt", content: "b" } },
        ],
      },
    };
    const p = new FakeProvider("fake", [twoWrites, say("ok")]);
    const { agent } = setup({ providers: [p], mode: "ask", prompter });
    expect((await agent.run("write two files", { signal: ctl.signal })).stopReason).toBe("aborted");

    await agent.run("go on");
    const sent = p.requests[1]!.messages;
    const results = sent.filter((m) => m.role === "tool");
    expect(results.map((m) => m.role === "tool" && m.toolCallId)).toEqual(["w1", "w2"]);
    expect(results[1]!.content).toMatch(/Not run: the user interrupted/);
  });

  it("repairs a resumed conversation whose last tool call has no result", async () => {
    const p = new FakeProvider("fake", [say("ok")]);
    const { agent } = setup({ providers: [p] });
    agent.restore([
      { role: "user", content: "read it" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "hello.txt" } }],
      },
    ]);
    await agent.run("go on");
    expect(p.requests[0]!.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "user",
    ]);
  });

  it("offers a checkpoint after every step, so a crash mid-turn loses at most the running step", async () => {
    const p = new FakeProvider("fake", [callTool("read_file", { path: "hello.txt" }), say("done")]);
    const { agent } = setup({ providers: [p] });
    const saved: string[] = [];
    await agent.run("read hello.txt", {
      onCheckpoint: () => saved.push(agent.messages.map((m) => m.role).join(",")),
    });
    // the tool request is saved before the tool runs: a crash during it still leaves the call on record
    expect(saved).toEqual(["user", "user,assistant", "user,assistant,tool", "user,assistant,tool,assistant"]);
  });

  it("forgets which files were read when the conversation is reset", async () => {
    const edit = callTool("edit_file", { path: "hello.txt", old_string: "world", new_string: "bee" }, "e");
    const p = new FakeProvider("fake", [
      callTool("read_file", { path: "hello.txt" }),
      edit,
      say("edited"),
      edit,
      say("refused"),
    ]);
    const { agent, dir } = setup({ providers: [p] });
    await agent.run("change world to bee");
    expect(readFileSync(path.join(dir, "hello.txt"), "utf8")).toBe("hello bee\n");

    writeFileSync(path.join(dir, "hello.txt"), "hello world\n");
    agent.reset();
    await agent.run("do it again"); // the model edits from memory, without reading: refused
    const result = p.requests[4]!.messages.at(-1)!;
    expect(result.role === "tool" && result.isError).toBe(true);
    expect(result.content).toMatch(/Read hello.txt with read_file before you edit it/);
  });
});

describe("system prompt", () => {
  const systemOf = (p: FakeProvider, i: number) => p.requests[i]!.messages[0]!.content;

  it("names the model and the configured shell", async () => {
    const p = new FakeProvider("fake", [say("ok")]);
    const { agent } = setup({
      providers: [p],
      settings: { shell: String.raw`C:\Program Files\PowerShell\7\pwsh.exe` },
    });
    await agent.run("hi");
    const system = systemOf(p, 0);
    expect(system).toContain('you are running on m1 (fake model "m1")');
    expect(system).toContain("pwsh.exe (PowerShell syntax");
    expect(system).toContain("Git: not a git repository");
  });

  it("is built once per session: editing AGENTS.md mid-session does not change it until /reset", async () => {
    const p = new FakeProvider("fake", [say("one"), say("two"), say("three")]);
    const { agent, dir } = setup({ providers: [p] });
    writeFileSync(path.join(dir, "AGENTS.md"), "rule A");
    await agent.run("first");
    writeFileSync(path.join(dir, "AGENTS.md"), "rule B");
    await agent.run("second");
    expect(systemOf(p, 1)).toBe(systemOf(p, 0));
    expect(systemOf(p, 1)).toContain("rule A");

    agent.reset();
    await agent.run("third");
    expect(systemOf(p, 2)).toContain("rule B");
  });

  it("gives each model its own prompt", async () => {
    const p = new FakeProvider("fake", [say("a"), say("b")]);
    const { agent } = setup({
      providers: [p],
      models: [model("m1"), model("small", { toolCalling: "text" })],
    });
    await agent.run("a", { model: "m1" });
    await agent.run("b", { model: "small" });
    expect(systemOf(p, 0)).toContain("running on m1");
    expect(systemOf(p, 1)).toContain("running on small");
    expect(systemOf(p, 1)).toContain("# Calling tools");
  });
});

describe("context efficiency", () => {
  /** A provider whose reported input is `factor` × bee's estimate, split into uncached and cache reads. */
  const scaledProvider = (inner: FakeProvider, factor: number): LlmProvider => ({
    id: inner.id,
    isAvailable: async () => true,
    chat: async (req) => {
      const r = await inner.chat(req);
      const real = Math.round(r.usage.inputTokens * factor);
      return {
        ...r,
        usage: {
          inputTokens: Math.round(real * 0.1),
          cacheReadTokens: real - Math.round(real * 0.1),
          outputTokens: 10,
        },
      };
    },
  });

  it("compacts rarely: down to compactTo, not just under the trigger", async () => {
    // Small outputs (under the 400-char elision threshold), so only dropping old messages can free space:
    // the case where compacting to just under the trigger used to repeat on every call.
    const lines = ("y".repeat(59) + "\n").repeat(50);
    const turn = async (compactTo?: number) => {
      const steps = Array.from({ length: 40 }, (_, i) =>
        callTool("read_file", { path: "data.txt", offset: i + 1, limit: 5 }, `r${i}`),
      );
      const p = new FakeProvider("fake", [...steps, say("done")]);
      const { agent, dir, events } = setup({
        providers: [p],
        models: [model("tiny", { contextWindow: 4_000, maxOutputTokens: 200 })],
        settings: { maxIterations: 50, ...(compactTo ? { compactTo } : {}) },
        compaction: new DefaultCompaction(),
      });
      writeFileSync(path.join(dir, "data.txt"), lines);
      const r = await agent.run("read data.txt piece by piece");
      expect(r.stopReason).toBe("done");
      return events.flatMap((e) => (e.type === "compaction" ? [e] : []));
    };

    const rare = await turn();
    expect(rare.length).toBeGreaterThan(0);
    expect(rare.length).toBeLessThanOrEqual(4);
    for (const c of rare) expect(c.afterTokens).toBeLessThanOrEqual(Math.floor(4_000 * 0.45) - 200);
    // Without the gap (target right under the trigger), the same turn compacts several times as often.
    expect((await turn(0.74)).length).toBeGreaterThanOrEqual(rare.length * 3);
  });

  it("counts the real system prompt: a long AGENTS.md makes compaction start earlier", async () => {
    const lines = ("z".repeat(79) + "\n").repeat(40);
    const script = [
      callTool("read_file", { path: "data.txt", limit: 40 }, "a"),
      callTool("read_file", { path: "data.txt", limit: 39 }, "b"),
      say("done"),
    ];
    const run = async (agentsMd: string) => {
      const p = new FakeProvider("fake", [...script]);
      const { agent, dir, events } = setup({
        providers: [p],
        models: [model("tiny", { contextWindow: 10_000, maxOutputTokens: 500 })],
        compaction: new DefaultCompaction(),
      });
      writeFileSync(path.join(dir, "data.txt"), lines);
      if (agentsMd) writeFileSync(path.join(dir, "AGENTS.md"), agentsMd);
      await agent.run("read it");
      return events.filter((e) => e.type === "compaction").length;
    };
    expect(await run("")).toBe(0);
    expect(await run("rule\n".repeat(4000))).toBeGreaterThan(0); // 20k chars ≈ 5.7k tokens of instructions
  });

  it("learns the model's real token counts (cache reads included) and uses them for /context", async () => {
    const inner = new FakeProvider("fake", [say("one"), say("two")]);
    const { agent } = setup({ providers: [scaledProvider(inner, 1.5)], settings: { model: "m1" } });
    const before = agent.contextBreakdown();
    expect(before.calibrated).toBe(false);
    await agent.run("hi");
    const after = agent.contextBreakdown();
    expect(after.calibrated).toBe(true);
    expect(after.systemTokens / before.systemTokens).toBeCloseTo(1.5, 1);
  });

  it("charges cache reads at the cache price", async () => {
    const inner = new FakeProvider("fake", [say("ok")]);
    const priced = model("m1", { inputCostPerMTok: 10, outputCostPerMTok: 0, cacheReadCostPerMTok: 1 });
    const { agent } = setup({ providers: [scaledProvider(inner, 1)], models: [priced] });
    const r = await agent.run("hi");
    const u = r.usage;
    expect(u.cacheReadTokens).toBeGreaterThan(0);
    expect(r.costUsd).toBeCloseTo((u.inputTokens * 10 + (u.cacheReadTokens ?? 0) * 1) / 1_000_000, 10);
  });

  it("caps one tool result at a share of a small model's window", async () => {
    const lines = ("w".repeat(99) + "\n").repeat(300); // 30k chars
    const run = async (contextWindow: number) => {
      const p = new FakeProvider("fake", [callTool("read_file", { path: "big.txt" }, "r"), say("done")]);
      const { agent, dir } = setup({
        providers: [p],
        models: [model("m", { contextWindow, maxOutputTokens: 2048 })],
        settings: { toolOutputMaxChars: 20_000 },
      });
      writeFileSync(path.join(dir, "big.txt"), lines);
      await agent.run("read big.txt");
      return agent.messages.find((m) => m.role === "tool")!.content.length;
    };
    const small = await run(16_384); // 15% of 14.3k tokens ≈ 7.5k chars
    expect(small).toBeLessThan(8_000);
    const large = await run(200_000); // the configured 20k applies
    expect(large).toBeGreaterThan(19_000);
    expect(large).toBeLessThan(20_200);
  });
});

describe("prompt-cache breaks", () => {
  const usage = (cacheReadTokens?: number) => ({
    inputTokens: 100,
    outputTokens: 10,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
  });
  const breaks = (events: AgentEvent[]) => events.filter((e) => e.type === "cache_break");

  it("reports a server-side break when the cached tokens drop on an unchanged prefix", async () => {
    const p = new FakeProvider("fake", [
      { ...say("one"), usage: usage(18_000) },
      { ...say("two"), usage: usage(0) },
    ]);
    const { agent, events } = setup({ providers: [p] });
    await agent.run("first");
    await agent.run("second");
    expect(breaks(events)).toMatchObject([
      { type: "cache_break", model: "m1", cause: "server", droppedTokens: 18_000 },
    ]);
    // Emitted inside the turn, so the renderer can put it in that turn's footer.
    const types = events.map((e) => e.type);
    expect(types.indexOf("cache_break")).toBeLessThan(types.lastIndexOf("turn_end"));
  });

  it("stays quiet after a compaction, a model switch, or without cache numbers", async () => {
    const shrink: CompactionStrategy = {
      compact: async (input) => ({
        messages: input.messages.slice(-1),
        beforeTokens: 0,
        afterTokens: 0,
        strategy: "test",
        summarized: false,
        warnings: [],
      }),
    };
    const compacted = new FakeProvider("fake", [
      { ...say("one"), usage: usage(18_000) },
      { ...say("two"), usage: usage(0) },
    ]);
    const a = setup({ providers: [compacted], compaction: shrink });
    await a.agent.run("first");
    await a.agent.compact();
    await a.agent.run("second");
    expect(breaks(a.events)).toEqual([]);

    const switched = new FakeProvider("fake", [
      { ...say("one"), usage: usage(18_000) },
      { ...say("two"), usage: usage(0) },
    ]);
    const b = setup({ providers: [switched], models: [model("m1"), model("m2")] });
    b.agent.setModel("m1");
    await b.agent.run("first");
    b.agent.setModel("m2");
    await b.agent.run("second");
    expect(breaks(b.events)).toEqual([]);

    const plain = new FakeProvider("fake", [say("one"), say("two")]);
    const c = setup({ providers: [plain] });
    await c.agent.run("first");
    await c.agent.run("second");
    expect(breaks(c.events)).toEqual([]);
  });
});
