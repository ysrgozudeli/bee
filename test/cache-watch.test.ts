import { describe, expect, it } from "vitest";
import { CacheWatch, detectBreak, snapshot } from "../src/agent/cache-watch.js";
import type { AgentEvent } from "../src/agent/events.js";
import { toTextToolProtocol } from "../src/llm/text-tool-calls.js";
import type { ChatRequest, Message, ToolSpec } from "../src/llm/types.js";
import { cacheBreakDetail, cacheBreakNote } from "../src/cli/render.js";

const tool: ToolSpec = { name: "read_file", description: "Read a file", parameters: { type: "object" } };
const history: Message[] = [
  { role: "user", content: "fix the bug" },
  {
    role: "assistant",
    content: "",
    toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "a.ts" } }],
  },
  { role: "tool", toolCallId: "c1", toolName: "read_file", content: "x = 1", isError: false },
];
const req = (
  messages: Message[],
  system = "You are bee.",
  tools = [tool],
): Pick<ChatRequest, "messages" | "tools"> => ({
  messages: [{ role: "system", content: system }, ...messages],
  tools,
});
const cached = (n: number) => ({ inputTokens: 100, outputTokens: 10, cacheReadTokens: n });
const MIN = 60_000;

describe("detectBreak", () => {
  const prev = snapshot(req(history), cached(18_000), 0);

  it("names the server when the prefix is unchanged, with the idle time", () => {
    const cur = snapshot(req([...history, { role: "user", content: "and now?" }]), cached(0), 7 * MIN);
    expect(detectBreak(prev, cur)).toEqual({ droppedTokens: 18_000, cause: "server", idleMs: 7 * MIN });
  });

  it("names a changed system prompt or tool list", () => {
    expect(detectBreak(prev, snapshot(req(history, "Other prompt"), cached(0), 1))?.cause).toBe("system");
    const tools = [{ ...tool, description: "Reads a file" }];
    expect(detectBreak(prev, snapshot(req(history, undefined, tools), cached(0), 1))?.cause).toBe("tools");
  });

  it("finds the first edited message", () => {
    const edited = history.map((m, i) => (i === 1 && m.role === "assistant" ? { ...m, content: "hm" } : m));
    expect(detectBreak(prev, snapshot(req(edited), cached(500), 1))).toMatchObject({
      cause: "history",
      messageIndex: 1,
      droppedTokens: 17_500,
    });
  });

  it("ignores small drops and providers that report no cache tokens", () => {
    expect(detectBreak(prev, snapshot(req(history), cached(18_000 - 1024), 1))).toBeUndefined();
    const none = { inputTokens: 100, outputTokens: 10 };
    expect(detectBreak(snapshot(req(history), none, 0), snapshot(req(history), none, 1))).toBeUndefined();
    expect(detectBreak(undefined, snapshot(req(history), cached(0), 1))).toBeUndefined();
  });

  it("needs a 10% drop on large caches", () => {
    const big = snapshot(req(history), cached(100_000), 0);
    expect(detectBreak(big, snapshot(req(history), cached(95_000), 1))).toBeUndefined();
    expect(detectBreak(big, snapshot(req(history), cached(89_000), 1))?.cause).toBe("server");
  });

  it("works on text-mode requests (tool calls rewritten as plain messages)", () => {
    const text = toTextToolProtocol(history);
    const p = snapshot(req(text, "sys", []), cached(9000), 0);
    const later = toTextToolProtocol([...history, { role: "user", content: "next" }]);
    expect(detectBreak(p, snapshot(req(later, "sys", []), cached(0), 1))?.cause).toBe("server");
    const changed = toTextToolProtocol(
      history.map((m) => (m.role === "tool" ? { ...m, content: "x = 2" } : m)),
    );
    expect(detectBreak(p, snapshot(req(changed, "sys", []), cached(0), 1))).toMatchObject({
      cause: "history",
    });
  });
});

describe("CacheWatch", () => {
  it("keeps one baseline per model and fills in the role of a changed message", () => {
    const w = new CacheWatch();
    expect(w.observe("a", req(history), cached(18_000), 0)).toBeUndefined();
    expect(w.observe("b", req(history), cached(0), 1)).toBeUndefined(); // another model: no baseline yet
    const edited = history.map((m) => (m.role === "tool" ? { ...m, content: "changed" } : m));
    expect(w.observe("a", req(edited), cached(0), 2)).toMatchObject({
      cause: "history",
      messageIndex: 2,
      role: "tool",
    });
  });

  it("forgets the baseline on reset", () => {
    const w = new CacheWatch();
    w.observe("a", req(history), cached(18_000), 0);
    w.reset("a");
    expect(w.observe("a", req(history), cached(0), 1)).toBeUndefined();
  });
});

describe("cache break rendering", () => {
  const ev = (over: Partial<Extract<AgentEvent, { type: "cache_break" }>>) =>
    ({
      type: "cache_break",
      model: "m",
      droppedTokens: 18_200,
      cause: "server",
      idleMs: 0,
      ...over,
    }) as const;
  // eslint-disable-next-line no-control-regex
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

  it("summarises a turn's breaks for the footer", () => {
    expect(cacheBreakNote([])).toBe("");
    expect(plain(cacheBreakNote([ev({ idleMs: 7 * MIN })]))).toBe("missed 18.2k (server, 7m idle)");
    expect(plain(cacheBreakNote([ev({ cause: "history", messageIndex: 6 })]))).toBe(
      "missed 18.2k (bee: message 7)",
    );
    expect(
      plain(cacheBreakNote([ev({ droppedTokens: 5000 }), ev({ droppedTokens: 26_000, cause: "tools" })])),
    ).toBe("missed 2× 31k (bee: tools)");
  });

  it("explains a break in verbose mode", () => {
    expect(plain(cacheBreakDetail(ev({ idleMs: 7 * MIN })))).toBe(
      "  ⚠ prompt cache missed: 18.2k tokens re-read (server evicted it, 7m idle)",
    );
    expect(plain(cacheBreakDetail(ev({ cause: "history", messageIndex: 6, role: "tool" })))).toBe(
      "  ⚠ prompt cache missed: 18.2k tokens re-read (bee changed message 7, tool)",
    );
  });
});
