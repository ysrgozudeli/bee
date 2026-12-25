/**
 * Provider-neutral message model.
 *
 * Every provider (Ollama, OpenAI-compatible servers, Anthropic, ...) translates to and from these types,
 * so the agent loop, router and tools never depend on a specific vendor's wire format.
 */

export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  /** Provider-assigned id, echoed back in the matching tool result. */
  id: string;
  name: string;
  /** Parsed JSON arguments. If the model produced invalid JSON this holds `{ __raw: "<text>" }`. */
  arguments: Record<string, unknown>;
}

export interface SystemMessage {
  role: "system";
  content: string;
}

export interface UserMessage {
  role: "user";
  content: string;
}

export interface AssistantMessage {
  role: "assistant";
  content: string;
  toolCalls: ToolCall[];
  /**
   * Opaque, provider-native form of this turn (e.g. Anthropic content blocks including thinking blocks).
   * A provider may replay it verbatim when the *same* provider+model continues the conversation, which
   * some APIs require for reasoning continuity. Other providers ignore it and use `content`/`toolCalls`.
   */
  native?: { provider: string; model: string; data: unknown };
}

export interface ToolMessage {
  role: "tool";
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

/** A tool as advertised to the model: name, description and a JSON Schema for its arguments. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** Abstract reasoning-effort hint. Providers map it to whatever knob they have (or ignore it). */
export type Effort = "low" | "medium" | "high";

export interface ChatRequest {
  /** Provider-specific model id, e.g. "qwen3-4b-16k" or "claude-sonnet-5-5". */
  model: string;
  messages: Message[];
  tools: ToolSpec[];
  maxOutputTokens: number;
  /** Omitted for models that reject sampling parameters. */
  temperature?: number;
  effort?: Effort;
  signal?: AbortSignal;
}

export interface Usage {
  /** Input tokens not served from the provider's prompt cache. */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens read from the provider's prompt cache (cheap: ~0.1× input on Anthropic). */
  cacheReadTokens?: number;
  /** Input tokens written to the provider's prompt cache (Anthropic charges ~1.25× input). */
  cacheWriteTokens?: number;
}

export type FinishReason = "stop" | "tool_calls" | "length" | "refusal" | "other";

export interface ChatResponse {
  message: AssistantMessage;
  usage: Usage;
  finishReason: FinishReason;
  /** Visible reasoning/thinking text if the provider returned any (for display/tracing only). */
  reasoning?: string;
}

export interface LlmProvider {
  /** Unique provider id from config, e.g. "ollama". */
  readonly id: string;
  chat(request: ChatRequest): Promise<ChatResponse>;
  /** Cheap reachability check used by `bee doctor` and the router's health filter. */
  isAvailable(signal?: AbortSignal): Promise<boolean>;
}

export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0 });

export const addUsage = (a: Usage, b: Usage): Usage => {
  const sum: Usage = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
  const read = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
  const write = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0);
  if (read) sum.cacheReadTokens = read;
  if (write) sum.cacheWriteTokens = write;
  return sum;
};

/** `a − b`, for the usage of one turn out of session totals. */
export const subtractUsage = (a: Usage, b: Usage): Usage => {
  const diff: Usage = {
    inputTokens: a.inputTokens - b.inputTokens,
    outputTokens: a.outputTokens - b.outputTokens,
  };
  const read = (a.cacheReadTokens ?? 0) - (b.cacheReadTokens ?? 0);
  const write = (a.cacheWriteTokens ?? 0) - (b.cacheWriteTokens ?? 0);
  if (read) diff.cacheReadTokens = read;
  if (write) diff.cacheWriteTokens = write;
  return diff;
};

/** The whole size of the request(s): uncached input plus what was read from or written to the cache. */
export const totalInputTokens = (u: Usage): number =>
  u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);

/** Share of the input served from the prompt cache (0–1), or undefined when nothing was cached. */
export const cacheHitRate = (u: Usage): number | undefined => {
  const total = totalInputTokens(u);
  return u.cacheReadTokens && total > 0 ? u.cacheReadTokens / total : undefined;
};
