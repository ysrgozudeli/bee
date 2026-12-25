import Anthropic from "@anthropic-ai/sdk";
import { LlmError, isRetryableStatus } from "./errors.js";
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

export interface AnthropicOptions {
  id: string;
  /** Omit to let the SDK resolve credentials (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, `ant auth login`). */
  apiKey?: string;
  baseUrl?: string;
  timeoutMs: number;
}

/**
 * Claude via the official Anthropic SDK (Messages API).
 *
 * Notes for current models (Claude 5.5 family):
 *  - sampling params (temperature, ...) are rejected, so we never send them;
 *  - thinking is adaptive by default; depth is controlled with `output_config.effort`;
 *  - assistant turns are replayed with their original content blocks (incl. thinking) when the same model
 *    continues, which the API needs for reasoning continuity across tool calls.
 */
export class AnthropicProvider implements LlmProvider {
  private readonly client: Anthropic;

  constructor(private readonly opts: AnthropicOptions) {
    this.client = new Anthropic({
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(opts.baseUrl ? { baseURL: opts.baseUrl } : {}),
      timeout: opts.timeoutMs,
      maxRetries: 0, // bee's RetryingProvider owns retries so every provider behaves the same
    });
  }

  get id(): string {
    return this.opts.id;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const system = req.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");

    let response: Anthropic.Message;
    try {
      response = await this.client.messages.create(
        {
          model: req.model,
          max_tokens: req.maxOutputTokens,
          ...(system ? { system } : {}),
          messages: this.toParams(req.messages, req.model),
          ...(req.tools.length > 0
            ? {
                tools: req.tools.map((t): Anthropic.Tool => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.parameters as Anthropic.Tool.InputSchema,
                })),
              }
            : {}),
          ...(req.effort ? { output_config: { effort: req.effort } } : {}),
          // Automatic prompt caching: the system prompt + tools + history prefix is reused across loop turns.
          cache_control: { type: "ephemeral" },
        },
        { ...(req.signal ? { signal: req.signal } : {}) },
      );
    } catch (err) {
      throw this.mapError(err);
    }

    let text = "";
    let reasoning = "";
    const toolCalls: ToolCall[] = [];
    for (const block of response.content) {
      if (block.type === "text") text += block.text;
      else if (block.type === "thinking") reasoning += block.thinking;
      else if (block.type === "tool_use") {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: (block.input ?? {}) as Record<string, unknown>,
        });
      }
    }

    const message: AssistantMessage = {
      role: "assistant",
      content: text,
      toolCalls,
      native: { provider: this.id, model: req.model, data: response.content },
    };
    return {
      message,
      usage: anthropicUsage(response.usage),
      finishReason: mapStop(response.stop_reason),
      ...(reasoning ? { reasoning } : {}),
    };
  }

  async isAvailable(signal?: AbortSignal): Promise<boolean> {
    try {
      await this.client.models.list({ limit: 1 }, { ...(signal ? { signal } : {}), timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  }

  /** Neutral history -> Messages API params. Consecutive tool results are merged into one user turn. */
  private toParams(messages: Message[], model: string): Anthropic.MessageParam[] {
    const out: Anthropic.MessageParam[] = [];
    let pendingResults: Anthropic.ToolResultBlockParam[] = [];
    const flush = () => {
      if (pendingResults.length) out.push({ role: "user", content: pendingResults });
      pendingResults = [];
    };

    for (const m of messages) {
      if (m.role === "system") continue;
      if (m.role === "tool") {
        pendingResults.push({
          type: "tool_result",
          tool_use_id: m.toolCallId,
          content: m.content,
          ...(m.isError ? { is_error: true } : {}),
        });
        continue;
      }
      flush();
      if (m.role === "user") {
        out.push({ role: "user", content: m.content });
      } else if (m.native && m.native.provider === this.id && m.native.model === model) {
        out.push({ role: "assistant", content: m.native.data as Anthropic.ContentBlockParam[] });
      } else {
        const blocks: Anthropic.ContentBlockParam[] = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        for (const c of m.toolCalls)
          blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments });
        if (blocks.length) out.push({ role: "assistant", content: blocks });
      }
    }
    flush();
    return out;
  }

  private mapError(err: unknown): LlmError {
    if (err instanceof Anthropic.APIConnectionError) {
      return new LlmError(`cannot reach Anthropic: ${err.message}`, {
        provider: this.id,
        retryable: true,
        cause: err,
      });
    }
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      return new LlmError(`Anthropic auth failed: ${err.message}`, {
        provider: this.id,
        status: err.status,
        retryable: false,
        fallbackable: true,
        cause: err,
      });
    }
    if (err instanceof Anthropic.APIError) {
      const status = err.status ?? 0;
      return new LlmError(`Anthropic API error ${status}: ${err.message}`, {
        provider: this.id,
        status,
        retryable: isRetryableStatus(status),
        cause: err,
      });
    }
    return new LlmError(String(err), { provider: this.id, cause: err });
  }
}

function mapStop(reason: string | null): FinishReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "length";
    case "refusal":
      return "refusal";
    default:
      return "other";
  }
}

/** Anthropic's `input_tokens` already excludes the cached part, which comes in two separate fields. */
export function anthropicUsage(u: {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}): Usage {
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    ...(u.cache_read_input_tokens ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
    ...(u.cache_creation_input_tokens ? { cacheWriteTokens: u.cache_creation_input_tokens } : {}),
  };
}
