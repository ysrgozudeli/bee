import type { Message, ToolCall } from "../llm/types.js";
import { truncateMiddle } from "../tools/util.js";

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

/**
 * Saves a tool's full output when it is too long to show, and returns where (an absolute path read tools can
 * open), or undefined if it could not be saved. Implemented outside the agent core (`ToolOutputStore`).
 */
export type SaveToolOutput = (output: string, call: { id: string; name: string }) => string | undefined;

/**
 * Fits a tool's output into `maxChars` for the model. Longer output keeps its start and end (the middle of a
 * log is rarely what matters) under a header with its real size, as Codex does; when `save` stores the
 * full output, the header names the file, so the model can read or grep the part it needs (as Claude Code
 * and pi do) instead of losing it.
 */
export function fitToolOutput(
  output: string,
  maxChars: number,
  call: { id: string; name: string },
  save?: SaveToolOutput,
): string {
  if (output.length <= maxChars) return output;
  const lines = output.split("\n").length;
  const size = `${output.length.toLocaleString("en-US")} characters, ${lines.toLocaleString("en-US")} lines`;
  const file = save?.(output, call);
  const header = file
    ? `[Output too large (${size}). Full output saved to ${file}. Only the start and the end are shown ` +
      `below; use read_file with offset or grep on that file for the rest.]\n`
    : `[Output too large (${size}). Only the start and the end are shown below.]\n`;
  return header + truncateMiddle(output, Math.max(0, maxChars - header.length - CUT_MARKER_ROOM));
}

/** Room for the "[... N characters truncated ...]" line `truncateMiddle` adds on top of what it keeps. */
const CUT_MARKER_ROOM = 60;
