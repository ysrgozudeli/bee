import { describe, expect, it } from "vitest";
import { closeOpenToolCalls, fitToolOutput } from "../src/agent/tool-results.js";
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

describe("fitToolOutput", () => {
  const call = { id: "c1", name: "run_command" };
  const lines = Array.from({ length: 3000 }, (_, i) => `log line ${i}`);
  const log = `${lines.join("\n")}\nFAILED: boom\n[exit code 1]`;
  const file = "C:/home/.bee/projects/x/tool-output/1-run_command-c1.txt";

  it("leaves output that fits alone", () => {
    expect(fitToolOutput("short", 100, call)).toBe("short");
  });

  it("saves long output and shows its start and end under a header naming the file", () => {
    const saved: string[] = [];
    const out = fitToolOutput(log, 2000, call, (o, c) => {
      saved.push(o);
      expect(c).toBe(call);
      return file;
    });
    expect(saved).toEqual([log]);
    expect(out.length).toBeLessThanOrEqual(2000);
    expect(
      out.startsWith(`[Output too large (${log.length.toLocaleString("en-US")} characters, 3,002 lines). `),
    ).toBe(true);
    expect(out).toContain(`Full output saved to ${file}.`);
    expect(out).toContain("log line 0\n");
    expect(out.endsWith("FAILED: boom\n[exit code 1]")).toBe(true);
  });

  it("still gives the real size when the output could not be saved", () => {
    const out = fitToolOutput(log, 2000, call, () => undefined);
    expect(out).toMatch(
      /^\[Output too large \([\d,]+ characters, 3,002 lines\)\. Only the start and the end/,
    );
    expect(out.length).toBeLessThanOrEqual(2000);
    expect(fitToolOutput(log, 2000, call)).toBe(out);
  });
});
