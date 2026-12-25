import type { Message, ToolCall } from "../llm/types.js";

/** The result recorded for a call the agent skipped because the user interrupted the turn. */
export const notRunResult = (call: ToolCall): Message => ({
  role: "tool",
  toolCallId: call.id,
  toolName: call.name,
  content: "Not run: the user interrupted the turn before this call started.",
  isError: true,
});

/** The result recorded for a call whose outcome was never written (a crash, an exception, an old session). */
const unknownResult = (call: ToolCall): Message => ({
  role: "tool",
  toolCallId: call.id,
  toolName: call.name,
  content:
    "No result was recorded: the turn ended before this call finished. It may or may not have run; check the " +
    "current state (files, git status) before relying on it or retrying it.",
  isError: true,
});

/**
 * Gives every assistant tool call a result. Providers reject a history where a tool call is not followed by
 * its result, so one missing result (an interrupted or crashed turn, a session saved like that) would break
 * every later turn. Missing results are added right after the results that are there. Returns the same array
 * when nothing is missing.
 */
export function closeOpenToolCalls(history: readonly Message[]): readonly Message[] {
  let out: Message[] | undefined;
  for (let i = 0; i < history.length; i++) {
    const m = history[i]!;
    if (m.role !== "assistant" || m.toolCalls.length === 0) {
      out?.push(m);
      continue;
    }
    let end = i + 1;
    const answered = new Set<string>();
    for (; end < history.length; end++) {
      const r = history[end]!;
      if (r.role !== "tool") break;
      answered.add(r.toolCallId);
    }
    const missing = m.toolCalls.filter((c) => !answered.has(c.id));
    if (missing.length > 0) out ??= history.slice(0, i);
    if (out) out.push(...history.slice(i, end), ...missing.map(unknownResult));
    i = end - 1;
  }
  return out ?? history;
}
