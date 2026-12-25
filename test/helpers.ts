import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateConversationTokens } from "../src/llm/tokens.js";
import type { ChatRequest, ChatResponse, LlmProvider } from "../src/llm/types.js";
import type { ModelProfile } from "../src/routing/types.js";

export const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "bee-test-"));

export function model(name: string, over: Partial<ModelProfile> = {}): ModelProfile {
  return {
    name,
    provider: "fake",
    model: name,
    locality: "local",
    contextWindow: 32_000,
    maxOutputTokens: 1000,
    speed: "normal",
    skills: { general: 3, coding: 3, reasoning: 3, architecture: 3 },
    toolCalling: "native",
    inputCostPerMTok: 0,
    outputCostPerMTok: 0,
    supportsEffort: false,
    enabled: true,
    ...over,
  };
}

/** A scripted provider: returns the queued responses in order and records every request. */
export class FakeProvider implements LlmProvider {
  readonly requests: ChatRequest[] = [];
  constructor(
    readonly id: string,
    private readonly script: Array<Partial<ChatResponse> | Error>,
  ) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.requests.push(structuredClone({ ...req, signal: undefined }));
    const next = this.script.shift();
    if (!next) throw new Error("FakeProvider: script exhausted");
    if (next instanceof Error) throw next;
    return {
      message: next.message ?? { role: "assistant", content: "", toolCalls: [] },
      // By default the request's own estimate, so the agent's learned token ratio stays 1.
      usage: next.usage ?? {
        inputTokens: estimateConversationTokens(req.messages, req.tools),
        outputTokens: 10,
      },
      finishReason: next.finishReason ?? ((next.message?.toolCalls.length ?? 0) > 0 ? "tool_calls" : "stop"),
    };
  }

  async isAvailable() {
    return true;
  }
}

export const say = (content: string): Partial<ChatResponse> => ({
  message: { role: "assistant", content, toolCalls: [] },
});
export const callTool = (
  name: string,
  args: Record<string, unknown>,
  id = `c_${name}`,
): Partial<ChatResponse> => ({
  message: { role: "assistant", content: "", toolCalls: [{ id, name, arguments: args }] },
});
