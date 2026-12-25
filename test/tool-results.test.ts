import { describe, expect, it } from "vitest";
import { closeOpenToolCalls } from "../src/agent/tool-results.js";
import type { Message } from "../src/llm/types.js";

const user = (content: string): Message => ({ role: "user", content });
const calls = (...ids: string[]): Message => ({
  role: "assistant",
  content: "",
  toolCalls: ids.map((id) => ({ id, name: "read_file", arguments: { path: `${id}.txt` } })),
});
const result = (id: string): Message => ({
  role: "tool",
  toolCallId: id,
  toolName: "read_file",
  content: "ok",
  isError: false,
});
const shape = (h: readonly Message[]) =>
  h.map((m) => (m.role === "tool" ? `tool:${m.toolCallId}${m.isError ? "!" : ""}` : m.role));

describe("closeOpenToolCalls", () => {
  it("returns the same history when every call has its result", () => {
    const h = [user("hi"), calls("a", "b"), result("a"), result("b"), { ...calls(), content: "done" }];
    expect(closeOpenToolCalls(h)).toBe(h);
  });

  it("adds missing results after the ones that are there", () => {
    const h = [user("hi"), calls("a", "b", "c"), result("a"), user("next")];
    const fixed = closeOpenToolCalls(h);
    expect(shape(fixed)).toEqual(["user", "assistant", "tool:a", "tool:b!", "tool:c!", "user"]);
    expect(fixed[3]!.content).toMatch(/may or may not have run/);
    expect(fixed[0]).toBe(h[0]); // the untouched messages are the same objects
  });

  it("closes calls at the end of the history and in several places", () => {
    const h = [user("1"), calls("a"), user("2"), calls("b", "c"), result("c")];
    expect(shape(closeOpenToolCalls(h))).toEqual([
      "user",
      "assistant",
      "tool:a!",
      "user",
      "assistant",
      "tool:c",
      "tool:b!",
    ]);
  });
});
