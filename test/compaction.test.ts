import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Agent } from "../src/agent/agent.js";
import {
  buildSummaryMessage,
  clearOldToolOutputs,
  findCutPoint,
  isSummaryMessage,
  outline,
  SUMMARY_HEADER,
  SummaryCompaction,
  type CompactionInput,
} from "../src/agent/context.js";
import type { AgentEvent } from "../src/agent/events.js";
import { transcriptReplay } from "../src/cli/render.js";
import type { ChatRequest, ChatResponse, LlmProvider, Message } from "../src/llm/types.js";
import { PermissionPolicy } from "../src/permissions/policy.js";
import { readSession, SessionStore } from "../src/session-store.js";
import { builtinTools } from "../src/tools/builtin/index.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { Workspace } from "../src/tools/workspace.js";
import { FakeProvider, model, say, tempDir } from "./helpers.js";

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

const user = (content: string): Message => ({ role: "user", content });
const reply = (content: string): Message => ({ role: "assistant", content, toolCalls: [] });
const call = (id: string, name: string, args: Record<string, unknown>): Message => ({
  role: "assistant",
  content: "",
  toolCalls: [{ id, name, arguments: args }],
});
const result = (id: string, name: string, content: string, isError = false): Message => ({
  role: "tool",
  toolCallId: id,
  toolName: name,
  content,
  isError,
});

const SUMMARY =
  "## Objective\n- fix the parser\n## Requirements\n- (none)\n## Decisions\n- (none)\n" +
  "## Work State\n### Completed\n- read the code\n### Active\n- (none)\n### Blocked\n- (none)\n" +
  "## Next Move\n- edit src/parser.ts\n## Relevant Files\n- src/parser.ts\n## Important Context\n- (none)";

const isSummaryRequest = (messages: readonly Message[]) => {
  const last = messages.at(-1);
  return (
    last?.role === "user" &&
    /^(Summarize the conversation above|Update the existing summary)/.test(last.content)
  );
};

/** A conversation of `turns` exchanges with long answers, so only summarising (or dropping) can shrink it. */
const longConversation = (turns: number, answerChars = 2000): Message[] =>
  Array.from({ length: turns }, (_, i) => [
    user(`prompt ${i}`),
    reply(`${i}:`.padEnd(answerChars, "a")),
  ]).flat();

const input = (messages: Message[], over: Partial<CompactionInput> = {}): CompactionInput => ({
  messages,
  tools: [],
  targetTokens: 1500,
  windowTokens: 8000,
  keepRecentTokens: 1000,
  ...over,
});

describe("clearOldToolOutputs", () => {
  it("replaces old long outputs with a gist of the call and keeps the last three", () => {
    const big = "line\n".repeat(200);
    const msgs: Message[] = [
      user("go"),
      call("a", "read_file", { path: "src/a.ts" }),
      result("a", "read_file", big),
      call("b", "run_command", { command: "npm test" }),
      result("b", "run_command", `${big}[exit code 1]`, true),
      ...["c", "d", "e"].flatMap((id) => [call(id, "read_file", { path: id }), result(id, "read_file", big)]),
    ];
    const out = clearOldToolOutputs(msgs);
    expect(out[2]!.content).toBe(
      "[old output cleared: read_file src/a.ts, 201 lines; run it again if you need it]",
    );
    expect(out[4]!.content).toMatch(/^\[old output cleared: run_command npm test, exit 1, \d+ lines/);
    expect(out.slice(-1)[0]!.content).toBe(big); // recent ones stay
    expect(out[1]).toBe(msgs[1]); // the call itself stays
  });

  it("returns the same array when nothing is cleared", () => {
    const msgs = [user("hi"), reply("hello")];
    expect(clearOldToolOutputs(msgs)).toBe(msgs);
  });

  it("drops big inputs of old write, edit and command calls and says so in their results", () => {
    const code = "export function retry() {}\nexport class Backoff {}\nconst DEFAULT_TIMEOUT = 5;\n".repeat(
      10,
    );
    const recent = ["r1", "r2", "r3"].flatMap((id) => [
      call(id, "read_file", { path: id }),
      result(id, "read_file", "ok"),
    ]);
    const msgs: Message[] = [
      user("go"),
      call("w", "write_file", { path: "src/retry.ts", content: code }),
      result("w", "write_file", "wrote 31 lines to src/retry.ts"),
      call("e", "edit_file", {
        path: "src/retry.ts",
        old_string: "a".repeat(300),
        new_string: "b".repeat(300),
      }),
      result("e", "edit_file", "edited src/retry.ts (1 replacement)"),
      call("c", "run_command", { command: `node -e "${"x".repeat(500)}"` }),
      result("c", "run_command", "[exit code 0]"),
      call("s", "write_file", { path: "small.txt", content: "tiny" }),
      result("s", "write_file", "wrote 1 lines to small.txt"),
      ...recent,
    ];
    const out = clearOldToolOutputs(msgs);
    const args = (i: number) => (out[i]!.role === "assistant" ? out[i]!.toolCalls[0]!.arguments : undefined);
    // the key is removed, not replaced by a placeholder a small model could copy
    expect(args(1)).toEqual({ path: "src/retry.ts" });
    expect(out[2]!.content).toBe(
      "wrote 31 lines to src/retry.ts\n[content not kept in history: 31 lines, defines retry, Backoff, " +
        "DEFAULT_TIMEOUT. Read the file if you need it.]",
    );
    expect(args(3)).toEqual({ path: "src/retry.ts" });
    expect(out[4]!.content).toContain("[old_string and new_string not kept in history.");
    expect(args(5)).toEqual({});
    expect(out[6]!.content).toMatch(/^\[exit code 0\]\n\[command not kept in history: node -e "x+…\]$/);
    expect(out[7]).toBe(msgs[7]); // small inputs stay
    expect(out.slice(-6)).toEqual(recent);
    // running it again changes nothing
    expect(clearOldToolOutputs(out)).toBe(out);
  });

  it("keeps the recent inputs of write calls", () => {
    const msgs: Message[] = [
      user("go"),
      call("w", "write_file", { path: "a.ts", content: "x\n".repeat(500) }),
      result("w", "write_file", "wrote 501 lines to a.ts"),
    ];
    expect(clearOldToolOutputs(msgs)).toBe(msgs);
  });

  it("keeps fewer than three recent results when they would fill a quarter of the window", () => {
    const big = "y".repeat(3500); // ~1000 tokens
    const msgs: Message[] = [
      user("go"),
      ...["a", "b", "c"].flatMap((id) => [call(id, "read_file", { path: id }), result(id, "read_file", big)]),
    ];
    // window 6000: a quarter is 1500 tokens, room for one result; the newest always stays
    const out = clearOldToolOutputs(msgs, { windowTokens: 6000 });
    expect(out[2]!.content).toMatch(/^\[old output cleared: read_file a/);
    expect(out[4]!.content).toMatch(/^\[old output cleared: read_file b/);
    expect(out[6]!.content).toBe(big);
    expect(clearOldToolOutputs(msgs, { windowTokens: 1000 })[6]!.content).toBe(big);
    expect(clearOldToolOutputs(msgs, { windowTokens: 100_000 })).toBe(msgs);
  });
});

describe("outline", () => {
  it("lists top-level declarations across languages", () => {
    expect(outline("export async function load() {}\n  const inner = 1;\ninterface Opts {}\n")).toBe(
      "load, Opts",
    );
    expect(outline("def main():\n    pass\nclass Parser:\n")).toBe("main, Parser");
    expect(outline("pub fn run() {}\npub(crate) struct State;\nfunc Serve() {}\n")).toBe("run, State, Serve");
    expect(outline("public final class App {}\n")).toBe("App");
    expect(outline("just text\n")).toBe("");
    const many = Array.from({ length: 10 }, (_, i) => `const v${i} = ${i};`).join("\n");
    expect(outline(many)).toBe("v0, v1, v2, v3, v4, v5, v6, v7, …");
  });
});

describe("findCutPoint", () => {
  it("never separates a tool result from its call", () => {
    const msgs: Message[] = [
      user("task"),
      call("a", "read_file", { path: "x" }),
      result("a", "read_file", "x".repeat(3000)),
      result("a", "read_file", "y".repeat(3000)),
      reply("done"),
      user("next"),
      call("b", "read_file", { path: "y" }),
      result("b", "read_file", "z".repeat(3000)),
    ];
    for (let keep = 0; keep < 4000; keep += 50) {
      const cut = findCutPoint(msgs, keep);
      if (cut > 0) expect(msgs[cut]!.role).not.toBe("tool");
    }
  });

  it("keeps the in-flight exchange whole when nothing else fits", () => {
    const msgs: Message[] = [
      user("task"),
      reply("ok"),
      call("a", "read_file", { path: "x" }),
      result("a", "read_file", "x".repeat(5000)),
    ];
    expect(findCutPoint(msgs, 10)).toBe(2);
  });
});

describe("SummaryCompaction", () => {
  it("summarises the old part with the history the last call sent, and keeps the recent part verbatim", async () => {
    const msgs = longConversation(8);
    const seen: { messages: Message[]; instruction: string }[] = [];
    const r = await new SummaryCompaction().compact(
      input(msgs, {
        summarize: async (messages, instruction) => {
          seen.push({ messages, instruction });
          return SUMMARY;
        },
      }),
    );
    expect(r.summarized).toBe(true);
    expect(seen).toHaveLength(1);
    // A prefix of the same messages, by identity: the provider's prompt cache serves it.
    seen[0]!.messages.forEach((m, i) => expect(m).toBe(msgs[i]));
    expect(seen[0]!.instruction).toMatch(/^Summarize the conversation above/);
    expect(isSummaryMessage(r.messages[0]!)).toBe(true);
    const kept = r.messages.slice(1);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(msgs.slice(msgs.length - kept.length));
    expect(r.afterTokens).toBeLessThan(r.beforeTokens);
  });

  it("stops after clearing tool outputs when that is enough (no model call)", async () => {
    const big = "x".repeat(4000);
    const msgs: Message[] = [
      user("go"),
      ...["a", "b", "c", "d", "e"].flatMap((id) => [
        call(id, "read_file", { path: id }),
        result(id, "read_file", big),
      ]),
    ];
    let calls = 0;
    const r = await new SummaryCompaction().compact(
      input(msgs, {
        targetTokens: 4000,
        summarize: async () => {
          calls++;
          return SUMMARY;
        },
      }),
    );
    expect(calls).toBe(0);
    expect(r.summarized).toBe(false);
    expect(r.strategy).toBe("clear-tool-output");
  });

  it("builds file lists and the user's words in code, and carries them across compactions", async () => {
    const first: Message[] = [
      user("fix the parser, keep the API"),
      call("a", "read_file", { path: "src/parser.ts" }),
      result("a", "read_file", "p".repeat(3000)),
      call("b", "edit_file", { path: "src/lexer.ts", old_string: "x", new_string: "y" }),
      result("b", "edit_file", "edited"),
      reply("r".repeat(3000)),
      user("now the tests"),
      reply("t".repeat(3000)),
    ];
    const instructions: string[] = [];
    const summarize = async (_m: Message[], instruction: string) => {
      instructions.push(instruction);
      return SUMMARY;
    };
    const one = await new SummaryCompaction().compact(input(first, { summarize, keepRecentTokens: 900 }));
    const summary1 = one.messages[0]!.content;
    expect(summary1.startsWith(SUMMARY_HEADER)).toBe(true);
    expect(summary1).toContain("<read-files>\nsrc/parser.ts\n</read-files>");
    expect(summary1).toContain("<modified-files>\nsrc/lexer.ts\n</modified-files>");
    expect(summary1).toContain("fix the parser, keep the API");

    const second = [
      ...one.messages,
      user("also README please"),
      call("c", "write_file", { path: "README.md", content: "x" }),
      result("c", "write_file", "wrote"),
      reply("w".repeat(3000)),
      user("and finally docs"),
      reply("d".repeat(3000)),
    ];
    const two = await new SummaryCompaction().compact(input(second, { summarize, keepRecentTokens: 900 }));
    expect(instructions[1]).toMatch(/^Update the existing summary/);
    const summary2 = two.messages[0]!.content;
    expect(two.messages.filter(isSummaryMessage)).toHaveLength(1);
    expect(summary2).toContain("<read-files>\nsrc/parser.ts\n</read-files>");
    expect(summary2).toContain("<modified-files>\nsrc/lexer.ts\nREADME.md\n</modified-files>");
    // Newest first; the words from before the first compaction are still there.
    const words = summary2.slice(summary2.indexOf("<user-messages>"));
    expect(words.indexOf("also README please")).toBeLessThan(words.indexOf("fix the parser, keep the API"));
  });

  it("adds the /compact focus to the instruction", async () => {
    let instruction = "";
    await new SummaryCompaction().compact(
      input(longConversation(8), {
        focus: "the lexer bug",
        summarize: async (_m, i) => {
          instruction = i;
          return SUMMARY;
        },
      }),
    );
    expect(instruction).toContain("Keep everything about the lexer bug in detail; the rest briefly.");
  });

  it("retries an off-template reply once, then falls back to dropping with a warning", async () => {
    const replies = ["sure, here you go", SUMMARY];
    const ok = await new SummaryCompaction().compact(
      input(longConversation(8), { summarize: async () => replies.shift()! }),
    );
    expect(ok.summarized).toBe(true);
    expect(replies).toHaveLength(0);

    let calls = 0;
    const bad = await new SummaryCompaction().compact(
      input(longConversation(8), {
        summarize: async () => {
          calls++;
          return "no.";
        },
      }),
    );
    expect(calls).toBe(2);
    expect(bad.summarized).toBe(false);
    expect(bad.strategy).toContain("drop-oldest");
    expect(bad.warnings[0]).toMatch(/no summary: .*template; dropped \d+ old messages instead/);
  });

  it("falls back when the summary request fails, and rethrows when interrupted", async () => {
    const failed = await new SummaryCompaction().compact(
      input(longConversation(8), {
        summarize: async () => {
          throw new Error("timeout");
        },
      }),
    );
    expect(failed.warnings[0]).toContain("the summary request failed (timeout)");

    const ctrl = new AbortController();
    await expect(
      new SummaryCompaction().compact(
        input(longConversation(8), {
          signal: ctrl.signal,
          summarize: async () => {
            ctrl.abort();
            throw new Error("aborted");
          },
        }),
      ),
    ).rejects.toThrow("aborted");
  });

  it("clips tool outputs in the summary request when the full history does not fit", async () => {
    const msgs: Message[] = [
      user("go"),
      call("a", "read_file", { path: "a" }),
      result("a", "read_file", "x".repeat(20_000)),
      reply("ok"),
      ...longConversation(4, 1500),
    ];
    let sent: Message[] = [];
    await new SummaryCompaction().compact(
      input(msgs, {
        requestBudget: 4000,
        summarize: async (m) => {
          sent = m;
          return SUMMARY;
        },
      }),
    );
    expect(sent[2]!.content.length).toBeLessThan(2100);
    expect(sent[2]!.content).toContain("[clipped: 20000 chars in all]");
  });

  /** A task, then `n` file reads of `chars` each: a tool-heavy turn like the ones on a 16k local model. */
  const reads = (n: number, chars: number): Message[] => [
    user("fix the failing test"),
    ...Array.from({ length: n }, (_, i) => [
      call(`r${i}`, "read_file", { path: `src/f${i}.ts` }),
      result(`r${i}`, "read_file", `${i}`.padEnd(chars, "x")),
    ]).flat(),
  ];

  it("never drops recent messages that the summary does not cover", async () => {
    // The 16k-model case: ~770 tokens of tool definitions count against a small target too.
    const msgs = reads(10, 2500);
    const tools = [{ name: "t", description: "d".repeat(2700), parameters: {} }];
    const summarised: Message[][] = [];
    const r = await new SummaryCompaction().compact(
      input(msgs, {
        tools,
        targetTokens: 2600,
        ceilingTokens: 6000,
        windowTokens: 12_000,
        keepRecentTokens: 15_000,
        summarize: async (m) => {
          summarised.push(m);
          return SUMMARY;
        },
      }),
    );
    expect(r.strategy).not.toContain("drop-oldest");
    expect(r.warnings).toEqual([]);
    expect(r.afterTokens).toBeLessThanOrEqual(6000);
    // Every original message went into the summary or is still there.
    const keptIds = new Set(r.messages.flatMap((m) => (m.role === "tool" ? [m.toolCallId] : [])));
    const coveredIds = new Set(summarised.flat().flatMap((m) => (m.role === "tool" ? [m.toolCallId] : [])));
    for (let i = 0; i < 10; i++) expect(keptIds.has(`r${i}`) || coveredIds.has(`r${i}`)).toBe(true);
  });

  it("keeps less verbatim when the summary itself is long, instead of overshooting the target", async () => {
    const msgs = longConversation(10, 2000);
    const r = await new SummaryCompaction().compact(
      input(msgs, {
        targetTokens: 2500,
        windowTokens: 20_000,
        keepRecentTokens: 15_000,
        summarize: async () => SUMMARY,
      }),
    );
    expect(r.strategy).toBe("clear-tool-output + summary");
    expect(r.afterTokens).toBeLessThanOrEqual(2500);
    expect(r.messages.length - 1).toBeGreaterThan(0); // something recent is still verbatim
  });

  it("folds more into the summary when the result is still over the ceiling", async () => {
    const msgs = longConversation(12, 2000);
    const instructions: string[] = [];
    const long = `${SUMMARY}\n- ${"detail ".repeat(1300)}`; // ~2.6k tokens: more than the 1.5k planned for
    const r = await new SummaryCompaction().compact(
      input(msgs, {
        targetTokens: 3000,
        ceilingTokens: 3500,
        windowTokens: 20_000,
        keepRecentTokens: 15_000,
        summarize: async (_m, instruction) => {
          instructions.push(instruction);
          return instructions.length === 1 ? long : SUMMARY;
        },
      }),
    );
    expect(instructions).toHaveLength(2);
    expect(instructions[1]).toMatch(/^Update the existing summary/);
    expect(r.strategy).toBe("clear-tool-output + summary + summary");
    expect(r.messages.filter(isSummaryMessage)).toHaveLength(1);
    expect(r.afterTokens).toBeLessThanOrEqual(3500);
  });

  it("drops only as a last resort after summarising, down to the ceiling, and says what was lost", async () => {
    const msgs = longConversation(12, 2000);
    const long = `${SUMMARY}\n- ${"detail ".repeat(1300)}`;
    let calls = 0;
    const r = await new SummaryCompaction().compact(
      input(msgs, {
        targetTokens: 3000,
        ceilingTokens: 3500,
        windowTokens: 20_000,
        keepRecentTokens: 15_000,
        summarize: async () => {
          if (++calls === 1) return long;
          throw new Error("server went away");
        },
      }),
    );
    expect(r.summarized).toBe(true);
    expect(r.strategy).toMatch(/^clear-tool-output \+ summary \+ drop-oldest\(\d+\)$/);
    expect(r.afterTokens).toBeLessThanOrEqual(3500);
    expect(r.warnings[0]).toMatch(/dropped \d+ recent messages that the summary does not cover/);
  });

  it("keeps the user's words within the budget, newest first", () => {
    const summarised = Array.from({ length: 30 }, (_, i) => [
      user(`request ${i} `.padEnd(400, "x")),
      reply("ok"),
    ]).flat();
    const m = buildSummaryMessage({ summary: SUMMARY, summarised, userBudgetTokens: 500 });
    expect(m.content).toContain("request 29");
    expect(m.content).not.toContain("request 0 ");
    expect(m.content).toMatch(/\(\d+ older messages not kept\)/);
  });
});

// ---- the agent ----------------------------------------------------------------------------------------------

/** Answers summary requests with `summary` (recording them) and passes everything else to `inner`. */
class SummarizingProvider implements LlmProvider {
  readonly id: string;
  readonly summaryRequests: ChatRequest[] = [];
  readonly requests: ChatRequest[] = [];
  constructor(
    private readonly inner: FakeProvider,
    private readonly summary = SUMMARY,
  ) {
    this.id = inner.id;
  }
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const copy = structuredClone({ ...req, signal: undefined });
    this.requests.push(copy);
    if (!isSummaryRequest(req.messages)) return this.inner.chat(req);
    this.summaryRequests.push(copy);
    return {
      message: { role: "assistant", content: this.summary, toolCalls: [] },
      usage: { inputTokens: 100, outputTokens: 50 },
      finishReason: "stop",
    };
  }
  async isAvailable() {
    return true;
  }
}

function agentWith(provider: LlmProvider, window = 12_000) {
  const dir = tempDir();
  const tools = new ToolRegistry();
  for (const t of builtinTools()) tools.register(t);
  const events: AgentEvent[] = [];
  const agent = new Agent({
    settings: {
      maxIterations: 10,
      maxCostUsd: 1,
      toolOutputMaxChars: 10_000,
      commandTimeoutMs: 10_000,
      shell: true,
      compactAt: 0.75,
      model: "m",
    },
    workspace: new Workspace(dir),
    providers: new Map([[provider.id, provider]]),
    models: [model("m", { provider: provider.id, contextWindow: window, maxOutputTokens: 500 })],
    tools,
    permissions: new PermissionPolicy({ mode: "auto", allowedCommands: [], deniedCommands: [] }),
  });
  agent.on((e) => events.push(e));
  return { agent, events, dir };
}

const answers = (n: number, chars = 6000) =>
  Array.from({ length: n }, (_, i) => say(`answer ${i} `.padEnd(chars, "a")));

describe("Agent with summarising compaction", () => {
  it("asks for the summary with the same system prompt, tools and history, plus one user message", async () => {
    const p = new SummarizingProvider(new FakeProvider("fake", answers(12)));
    const { agent, events } = agentWith(p);
    for (let i = 0; i < 12 && p.summaryRequests.length === 0; i++) await agent.run(`prompt ${i}`);
    expect(p.summaryRequests).toHaveLength(1);

    const s = p.summaryRequests[0]!;
    const before = p.requests[p.requests.indexOf(s) - 1]!; // the last call before compacting
    expect(s.tools).toEqual(before.tools);
    expect(s.messages[0]).toEqual(before.messages[0]); // the system prompt
    // The summary request's history is a prefix of the last request's (+ the new prompt), then the instruction.
    const history = s.messages.slice(0, -1);
    history.forEach((m, i) => expect(m).toEqual(before.messages[i] ?? m));
    expect(s.messages.at(-1)!.content).toMatch(/^Summarize the conversation above/);

    const c = events.find((e) => e.type === "compaction");
    expect(c).toMatchObject({ type: "compaction", summarized: true });
    const next = p.requests.at(-1)!;
    expect(isSummaryMessage(next.messages[1]!)).toBe(true);
    expect(next.messages.at(-1)!.content).toMatch(/^prompt \d+$/); // the new prompt is kept verbatim
  });

  it("passes a ceiling between the target and the trigger, leaving room for one tool result", async () => {
    const seen: CompactionInput[] = [];
    const { agent } = agentWith(new FakeProvider("fake", answers(12)));
    (agent as unknown as { compaction: { compact(i: CompactionInput): Promise<unknown> } }).compaction = {
      async compact(i: CompactionInput) {
        seen.push(i);
        return {
          messages: i.messages,
          beforeTokens: 0,
          afterTokens: 0,
          strategy: "none",
          summarized: false,
          warnings: [],
        };
      },
    };
    for (let i = 0; i < 12 && seen.length === 0; i++) await agent.run(`prompt ${i}`);
    const c = seen[0]!;
    // Window 12k, output 500 (request tokens): target 0.45 × 12000 − 500 = 4900, trigger 0.75 × 12000 − 500 =
    // 8500, one tool result at most 15% of 11.5k tokens = 6037 chars ≈ 1725 tokens. Both values are passed
    // net of the same system prompt, so their difference is exact.
    expect(c.ceilingTokens! - c.targetTokens).toBe(8500 - 1725 - 4900);
  });

  it("a second compaction updates the summary instead of summarising it", async () => {
    const p = new SummarizingProvider(new FakeProvider("fake", answers(30)));
    const { agent } = agentWith(p);
    for (let i = 0; i < 30 && p.summaryRequests.length < 2; i++) await agent.run(`prompt ${i}`);
    expect(p.summaryRequests).toHaveLength(2);
    expect(p.summaryRequests[1]!.messages.at(-1)!.content).toMatch(/^Update the existing summary/);
    expect(agent.messages.filter(isSummaryMessage)).toHaveLength(1);
  });

  it("/compact summarises now, with the focus, whatever the size", async () => {
    const p = new SummarizingProvider(new FakeProvider("fake", answers(3, 200)));
    const { agent, events } = agentWith(p, 200_000);
    for (let i = 0; i < 3; i++) await agent.run(`prompt ${i}`);
    expect(events.some((e) => e.type === "compaction")).toBe(false);

    const r = await agent.compact({ focus: "the parser" });
    expect(r?.summarized).toBe(true);
    expect(p.summaryRequests[0]!.messages.at(-1)!.content).toContain("Keep everything about the parser");
    expect(isSummaryMessage(agent.messages[0]!)).toBe(true);
    expect(agent.messages.at(-2)).toMatchObject({ role: "user", content: "prompt 2" });
    expect(events.find((e) => e.type === "compaction")).toMatchObject({ summarized: true });
  });

  it("/compact on an empty conversation does nothing", async () => {
    const p = new SummarizingProvider(new FakeProvider("fake", []));
    const { agent } = agentWith(p);
    expect(await agent.compact()).toBeUndefined();
    expect(p.requests).toHaveLength(0);
  });

  it("an interrupt while summarising leaves the history untouched", async () => {
    const ctrl = new AbortController();
    const inner = new FakeProvider("fake", answers(3, 200));
    const p: LlmProvider = {
      id: "fake",
      chat: async (req) => {
        if (!isSummaryRequest(req.messages)) return inner.chat(req);
        ctrl.abort();
        throw new Error("aborted");
      },
      isAvailable: async () => true,
    };
    const { agent } = agentWith(p, 200_000);
    for (let i = 0; i < 3; i++) await agent.run(`prompt ${i}`);
    const before = agent.messages;
    expect(await agent.compact({ signal: ctrl.signal })).toBeUndefined();
    expect(agent.messages).toBe(before);
  });
});

// ---- the session file -----------------------------------------------------------------------------------------

describe("session file v2", () => {
  it("keeps the full transcript, resumes from the compacted view and marks the compaction", () => {
    const home = tempDir();
    const store = new SessionStore(home, path.join(home, "ws"));
    const original = [user("first task"), reply("a".repeat(100)), user("second"), reply("b")];
    store.save(original);
    const compacted: Message[] = [
      { role: "user", content: `${SUMMARY_HEADER}\n<summary>\n${SUMMARY}\n</summary>` },
      user("second"),
      reply("b"),
    ];
    store.markCompacted(compacted, {
      strategy: "clear-tool-output + summary",
      beforeTokens: 11_800,
      afterTokens: 5200,
    });
    const later = [...compacted, user("third"), reply("c")];
    store.save(later);

    const lines = readFileSync(store.file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; version?: number });
    expect(lines.map((l) => l.type)).toEqual([
      "meta",
      "message",
      "message",
      "message",
      "message",
      "compact",
      "message",
      "message",
    ]);
    expect(lines[0]!.version).toBe(2);

    const saved = store.load(store.id)!;
    expect(saved.messages).toEqual(later); // what the model had
    expect(saved.title).toBe("first task");
    expect(saved.compactions).toBe(1);
    expect(saved.messageCount).toBe(6);
    expect(saved.transcript).toHaveLength(7);

    const text = strip(transcriptReplay(saved.transcript));
    expect(text).toContain("first task");
    expect(text).toContain("── compacted here: 11.8k → 5.2k tokens ──");
    expect(text.indexOf("compacted here")).toBeLessThan(text.indexOf("third"));
  });

  it("writes a compact line for a compaction before anything was saved", () => {
    const home = tempDir();
    const store = new SessionStore(home, path.join(home, "ws"));
    store.markCompacted([user("x")], { strategy: "summary", beforeTokens: 2, afterTokens: 1 });
    expect(store.load(store.id)!.messages).toEqual([user("x")]);
  });

  it("still reads version 1 files", () => {
    const dir = tempDir();
    const file = path.join(dir, "old.jsonl");
    writeFileSync(
      file,
      [
        { type: "meta", version: 1, id: "old", workspace: dir, createdAt: "2026-12-01T00:00:00Z" },
        { type: "message", message: user("hello") },
        { type: "message", message: reply("hi") },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    const s = readSession(file)!;
    expect(s.messages).toEqual([user("hello"), reply("hi")]);
    expect(s.transcript).toEqual(s.messages);
    expect(s.compactions).toBe(0);
  });

  it("shows a summary in the live history as a marker, not as a prompt", () => {
    const text = strip(
      transcriptReplay([
        { role: "user", content: `${SUMMARY_HEADER}\n<summary>x</summary>` },
        user("go"),
        reply("ok"),
      ]),
    );
    expect(text).toContain("── earlier conversation summarised ──");
    expect(text).not.toContain(SUMMARY_HEADER);
  });
});
