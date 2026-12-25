import { LlmError, isRetryableStatus } from "./errors.js";
import { stripThinkTags } from "./text-tool-calls.js";
import type {
  AssistantMessage,
  ChatRequest,
  ChatResponse,
  FinishReason,
  LlmProvider,
  Message,
  ToolCall,
  Usage,
} from "./types.js";

export interface OpenAiCompatibleOptions {
  id: string;
  /** e.g. http://localhost:11434/v1 (Ollama), http://localhost:1234/v1 (LM Studio), https://api.openai.com/v1 */
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
  /** Send `reasoning_effort` (only for servers that accept it). */
  sendReasoningEffort?: boolean;
  extraHeaders?: Record<string, string>;
}

/**
 * Provider for any server that speaks the OpenAI Chat Completions protocol: Ollama, LM Studio, llama.cpp
 * server, vLLM, OpenAI, OpenRouter, ... Implemented with plain `fetch` so the wire format is easy to study.
 */
export class OpenAiCompatibleProvider implements LlmProvider {
  constructor(private readonly opts: OpenAiCompatibleOptions) {}

  get id(): string {
    return this.opts.id;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages.map(toWire),
      max_tokens: req.maxOutputTokens,
      stream: false,
    };
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.effort && this.opts.sendReasoningEffort) body.reasoning_effort = req.effort;

    const json = await this.post("/chat/completions", body, req.signal);
    return parseResponse(json, this.id);
  }

  async isAvailable(signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await fetch(`${this.opts.baseUrl}/models`, {
        headers: this.headers(),
        signal: anySignal(signal, AbortSignal.timeout(5000)), // generous: a busy llama.cpp box can be slow to answer
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      ...(this.opts.apiKey ? { Authorization: `Bearer ${this.opts.apiKey}` } : {}),
      ...this.opts.extraHeaders,
    };
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<WireResponse> {
    let res: Response;
    try {
      res = await fetch(`${this.opts.baseUrl}${path}`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: anySignal(signal, AbortSignal.timeout(this.opts.timeoutMs)),
      });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if ((cause as Error).name === "TimeoutError") {
        // The server accepted the request but is too slow for it. Retrying the same request on the same
        // (busy) server just waits another full timeout, so fall back to another model instead.
        throw new LlmError(`${this.id} did not answer within ${Math.round(this.opts.timeoutMs / 1000)}s`, {
          provider: this.id,
          retryable: false,
          cause,
        });
      }
      // Connection refused / reset / DNS: transient more often than not; retry briefly, then fall back.
      throw new LlmError(`cannot reach ${this.opts.baseUrl}: ${(cause as Error).message}`, {
        provider: this.id,
        retryable: true,
        cause,
      });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new LlmError(`HTTP ${res.status} from ${this.id}: ${text.slice(0, 500)}`, {
        provider: this.id,
        status: res.status,
        retryable: isRetryableStatus(res.status),
        // A 400 usually means *this request* is wrong for this model (e.g. too long); another model may cope.
        fallbackable: res.status !== 401 && res.status !== 403,
      });
    }
    return (await res.json()) as WireResponse;
  }
}

// ---- wire format -------------------------------------------------------------------------------------

interface WireToolCall {
  id?: string;
  type?: string;
  function: { name: string; arguments: string | Record<string, unknown> };
}

interface WireResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning?: string; // Ollama
      reasoning_content?: string; // DeepSeek / vLLM / LM Studio
      tool_calls?: WireToolCall[];
    };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    /** OpenAI, vLLM and recent llama.cpp: the cached part of `prompt_tokens`. */
    prompt_tokens_details?: { cached_tokens?: number | null } | null;
  };
}

function toWire(m: Message): Record<string, unknown> {
  switch (m.role) {
    case "system":
    case "user":
      return { role: m.role, content: m.content };
    case "assistant":
      return {
        role: "assistant",
        content: m.content || null,
        ...(m.toolCalls.length > 0
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.arguments) },
              })),
            }
          : {}),
      };
    case "tool":
      return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
  }
}

function parseResponse(json: WireResponse, provider: string): ChatResponse {
  const choice = json.choices?.[0];
  if (!choice?.message) {
    throw new LlmError(`malformed response from ${provider}: no choices`, { provider, retryable: true });
  }
  const msg = choice.message;
  const { content, reasoning: inlineReasoning } = stripThinkTags(msg.content ?? "");
  const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((c, i) => ({
    id: c.id ?? `call_${Date.now()}_${i}`,
    name: c.function.name,
    arguments: parseArgs(c.function.arguments),
  }));
  const message: AssistantMessage = { role: "assistant", content, toolCalls };
  const reasoning = msg.reasoning ?? msg.reasoning_content ?? inlineReasoning;
  return {
    message,
    usage: openAiUsage(json.usage),
    finishReason: mapFinish(choice.finish_reason, toolCalls.length > 0),
    ...(reasoning ? { reasoning } : {}),
  };
}

function parseArgs(raw: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof raw !== "string") return raw ?? {};
  if (raw.trim() === "") return {};
  try {
    const v = JSON.parse(raw);
    return typeof v === "object" && v !== null ? v : { value: v };
  } catch {
    return { __raw: raw };
  }
}

function mapFinish(reason: string | undefined, hasCalls: boolean): FinishReason {
  if (hasCalls) return "tool_calls";
  switch (reason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool_calls":
      return "tool_calls";
    case "content_filter":
      return "refusal";
    default:
      return "other";
  }
}

export function anySignal(...signals: Array<AbortSignal | undefined>): AbortSignal {
  return AbortSignal.any(signals.filter((s): s is AbortSignal => s !== undefined));
}

/** `prompt_tokens` includes the cached part; bee's `inputTokens` means "uncached" for every provider. */
export function openAiUsage(u: WireResponse["usage"]): Usage {
  const prompt = u?.prompt_tokens ?? 0;
  const cached = Math.min(prompt, u?.prompt_tokens_details?.cached_tokens ?? 0);
  return {
    inputTokens: prompt - cached,
    outputTokens: u?.completion_tokens ?? 0,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
  };
}
