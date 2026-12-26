import type { Message, ToolCall } from "./types.js";

/**
 * Appended to the tool results when they end the conversation. The next request no longer has it, which
 * costs only these few tail tokens of prompt cache (`cache-watch.ts` ignores it when comparing prefixes).
 */
export const TEXT_RESULTS_NUDGE =
  "\n\nUse these results. Call another tool only if you need more information; otherwise answer in plain text.";

/**
 * Rewrites a conversation for models that call tools through text. Such models were not trained on the
 * API's `tool` role / `tool_calls` fields, so:
 *  - assistant tool calls become the JSON text the model is asked to produce;
 *  - tool results become a user message that clearly labels them as results.
 */
export function toTextToolProtocol(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  let pending: string[] = [];
  const flush = () => {
    if (pending.length) out.push({ role: "user", content: pending.join("\n\n") });
    pending = [];
  };
  for (const m of messages) {
    if (m.role === "tool") {
      pending.push(`Result of ${m.toolName}${m.isError ? " (ERROR)" : ""}:\n${m.content}`);
      continue;
    }
    flush();
    if (m.role === "assistant" && m.toolCalls.length > 0) {
      const json = m.toolCalls.map(
        (c) => "```json\n" + JSON.stringify({ name: c.name, arguments: c.arguments }) + "\n```",
      );
      out.push({ role: "assistant", content: json.join("\n"), toolCalls: [] });
    } else {
      out.push(m.role === "assistant" ? { role: "assistant", content: m.content, toolCalls: [] } : m);
    }
  }
  flush();
  if (out.at(-1)?.role === "user" && messages.at(-1)?.role === "tool") {
    const last = out.at(-1)!;
    last.content += TEXT_RESULTS_NUDGE;
  }
  return out;
}

/**
 * Fallback parser for models that *describe* a tool call in plain text instead of using the API's native
 * tool-calling channel. Small local models (e.g. qwen2.5-coder 3B) commonly emit:
 *
 *   ```json
 *   {"name": "read_file", "arguments": {"path": "pom.xml"}}
 *   ```
 *
 * or Hermes-style `<tool_call>{...}</tool_call>`. We only accept calls whose name is a known tool, so a
 * JSON example inside a normal answer is not mistaken for a call.
 */
export function extractTextToolCalls(text: string, knownTools: ReadonlySet<string>): ToolCall[] {
  const candidates: string[] = [];

  for (const m of text.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g)) candidates.push(m[1] ?? "");
  for (const m of text.matchAll(/```(?:json|tool_call)?\s*([\s\S]*?)```/g)) candidates.push(m[1] ?? "");
  if (candidates.length === 0) {
    const trimmed = text.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) candidates.push(trimmed);
  }

  const calls: ToolCall[] = [];
  for (const raw of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      const call = toToolCall(item, knownTools, calls.length);
      if (call) calls.push(call);
    }
  }
  return calls;
}

function toToolCall(item: unknown, known: ReadonlySet<string>, index: number): ToolCall | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const obj = item as Record<string, unknown>;
  // Accept {"name","arguments"} and OpenAI-ish {"function": {"name","arguments"}} shapes.
  const fn = (typeof obj.function === "object" && obj.function !== null ? obj.function : obj) as Record<
    string,
    unknown
  >;
  const name = fn.name;
  if (typeof name !== "string" || !known.has(name)) return undefined;
  let args = fn.arguments ?? fn.parameters ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      args = { __raw: args };
    }
  }
  if (typeof args !== "object" || args === null) args = {};
  return { id: `text_call_${Date.now()}_${index}`, name, arguments: args as Record<string, unknown> };
}

/** Remove `<think>...</think>` sections some reasoning models leave inline in the content. */
export function stripThinkTags(text: string): { content: string; reasoning?: string } {
  const parts: string[] = [];
  const content = text.replace(/<think>([\s\S]*?)<\/think>/g, (_m, inner: string) => {
    parts.push(inner.trim());
    return "";
  });
  return parts.length ? { content: content.trim(), reasoning: parts.join("\n") } : { content: text };
}
