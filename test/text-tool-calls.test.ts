import { describe, expect, it } from "vitest";
import { extractTextToolCalls, stripThinkTags } from "../src/llm/text-tool-calls.js";

const known = new Set(["read_file", "grep"]);

describe("extractTextToolCalls", () => {
  it("parses a fenced JSON call (qwen2.5-coder style)", () => {
    const calls = extractTextToolCalls(
      '```json\n{"name": "read_file", "arguments": {"path": "pom.xml"}}\n```',
      known,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: "read_file", arguments: { path: "pom.xml" } });
  });

  it("parses Hermes <tool_call> tags and string arguments", () => {
    const calls = extractTextToolCalls(
      '<tool_call>{"name":"grep","arguments":"{\\"pattern\\":\\"x\\"}"}</tool_call>',
      known,
    );
    expect(calls[0]?.arguments).toEqual({ pattern: "x" });
  });

  it("ignores JSON that is not a known tool", () => {
    expect(extractTextToolCalls('```json\n{"name": "Alice", "age": 3}\n```', known)).toEqual([]);
  });
});

describe("stripThinkTags", () => {
  it("separates inline reasoning from the answer", () => {
    expect(stripThinkTags("<think>hmm</think>Answer")).toEqual({ content: "Answer", reasoning: "hmm" });
  });
});
