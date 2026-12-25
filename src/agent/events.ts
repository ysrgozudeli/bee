import type { ChatRequest, ChatResponse, ToolCall, Usage } from "../llm/types.js";
import type { ToolResult } from "../tools/types.js";
import type { ModelSelection } from "./model-selector.js";

export type StopReason = "done" | "max_iterations" | "budget" | "loop" | "aborted" | "error";

/**
 * Everything the agent does is published as an event. The terminal UI, the JSONL tracer and plugins are
 * all just listeners — the loop itself never prints anything. That separation is what makes it easy to put
 * a different UI (web, IDE, Slack) on the same core.
 */
export type AgentEvent =
  | { type: "turn_start"; prompt: string }
  /** The model for this turn was picked (fixed, or by the selector when the selection is "auto"). */
  | { type: "route"; selection: ModelSelection }
  | { type: "reroute"; from: string; to: string; reason: string }
  | {
      type: "model_request";
      model: string;
      iteration: number;
      estimatedTokens: number;
      /** Exactly what the provider is sent (system prompt, history, tools), for traces. */
      request: Omit<ChatRequest, "signal">;
      /** Set for a request that is not a step of the task: "compaction" asks for a summary. */
      purpose?: "compaction";
    }
  | {
      type: "model_response";
      model: string;
      usage: Usage;
      costUsd: number;
      durationMs: number;
      finishReason: ChatResponse["finishReason"];
      /** The full normalized response (message, tool calls, reasoning), for traces. */
      response: ChatResponse;
    }
  | { type: "reasoning"; text: string }
  | { type: "assistant_text"; text: string; final: boolean }
  | { type: "tool_start"; call: ToolCall; summary: string }
  | { type: "tool_end"; call: ToolCall; result: ToolResult; durationMs: number }
  | { type: "tool_denied"; call: ToolCall; reason: string }
  | {
      type: "compaction";
      model: string;
      beforeTokens: number;
      afterTokens: number;
      strategy: string;
      /** True when the old part was replaced by a model-written summary (else cleared/dropped only). */
      summarized: boolean;
    }
  | { type: "retry"; provider: string; attempt: number; delayMs: number; error: string }
  | { type: "warning"; message: string }
  | {
      type: "turn_end";
      text: string;
      stopReason: StopReason;
      usage: Usage;
      costUsd: number;
      iterations: number;
    }
  | { type: "error"; message: string };

export type AgentListener = (event: AgentEvent) => void;
