/** Public API for embedding bee or writing plugins. */
export {
  Agent,
  type AgentDeps,
  type AgentSettings,
  type RunOptions,
  type TurnResult,
} from "./agent/agent.js";
export type { AgentEvent, AgentListener, StopReason } from "./agent/events.js";
export { DefaultCompaction, type CompactionStrategy } from "./agent/context.js";
export { createSession, type Session, type SessionOptions } from "./session.js";
export { loadConfig } from "./config/load.js";
export type { BeeConfig } from "./config/schema.js";
export type * from "./llm/types.js";
export { LlmError } from "./llm/errors.js";
export { OpenAiCompatibleProvider } from "./llm/openai-compatible.js";
export { AnthropicProvider } from "./llm/anthropic.js";
export { ModelRouter, DEFAULT_POLICY, type RoutingPolicy } from "./routing/router.js";
export { HeuristicClassifier, type TaskClassifier, type ClassificationInput } from "./routing/classifier.js";
export { LlmClassifier } from "./routing/llm-classifier.js";
export type * from "./routing/types.js";
export {
  defineTool,
  ToolError,
  ok,
  fail,
  type Tool,
  type ToolContext,
  type ToolResult,
  type ToolKind,
} from "./tools/types.js";
export { ToolRegistry } from "./tools/registry.js";
export { Workspace } from "./tools/workspace.js";
export { PermissionPolicy, type PermissionMode, type Prompter } from "./permissions/policy.js";
export type { BeePlugin } from "./plugins.js";
