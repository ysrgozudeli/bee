/**
 * Built-in defaults. Users override any part in ~/.bee/config.json (objects merge deeply; arrays replace).
 * Machines on your network (LAN models) are added there too: see `bee init` / `bee init --from-pi`.
 *
 * Skill levels (1..5) are rough, hand-assigned estimates — calibrate them with your own evals.
 * Prices are USD per million tokens (Anthropic list prices; Haiku is higher above 100K-token prompts).
 */
export const DEFAULT_CONFIG = {
  providers: {
    ollama: { type: "openai-compatible", baseUrl: "http://localhost:11434/v1" },
    anthropic: { type: "anthropic" },
  },
  models: {
    "qwen2.5-coder-3b": {
      provider: "ollama",
      model: "qwen2.5-coder-16k",
      locality: "local",
      contextWindow: 16384,
      maxOutputTokens: 2048,
      speed: "fast",
      skills: { general: 2, coding: 2, reasoning: 1, architecture: 1 },
      toolCalling: "text", // emits tool calls as JSON in its text
      temperature: 0.2,
    },
    "qwen3-4b": {
      provider: "ollama",
      model: "qwen3-4b-16k",
      locality: "local",
      contextWindow: 16384,
      maxOutputTokens: 4096,
      speed: "normal",
      skills: { general: 3, coding: 2, reasoning: 3, architecture: 2 },
      toolCalling: "native",
      temperature: 0.6,
    },
    "claude-haiku": {
      provider: "anthropic",
      model: "claude-haiku-5-5",
      locality: "cloud",
      contextWindow: 1_000_000,
      maxOutputTokens: 16000,
      speed: "fast",
      skills: { general: 4, coding: 4, reasoning: 4, architecture: 3 },
      inputCostPerMTok: 0.1,
      outputCostPerMTok: 0.5,
      cacheReadCostPerMTok: 0.01,
      cacheWriteCostPerMTok: 0.125,
      supportsEffort: true,
    },
    "claude-sonnet": {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      locality: "cloud",
      contextWindow: 1_000_000,
      maxOutputTokens: 16000,
      speed: "normal",
      skills: { general: 5, coding: 5, reasoning: 5, architecture: 4 },
      inputCostPerMTok: 2,
      outputCostPerMTok: 10,
      cacheReadCostPerMTok: 0.2,
      cacheWriteCostPerMTok: 2.5,
      supportsEffort: true,
    },
    "claude-opus": {
      provider: "anthropic",
      model: "claude-opus-5-5",
      locality: "cloud",
      contextWindow: 1_000_000,
      maxOutputTokens: 16000,
      speed: "normal",
      skills: { general: 5, coding: 5, reasoning: 5, architecture: 5 },
      inputCostPerMTok: 4,
      outputCostPerMTok: 20,
      cacheReadCostPerMTok: 0.4,
      cacheWriteCostPerMTok: 5,
      supportsEffort: true,
    },
  },
  routing: {
    classifier: "heuristic",
    classifierModel: "qwen2.5-coder-3b",
    defaults: { latency: "normal", privacy: "local-only", budget: "low" },
  },
  agent: {},
  permissions: {
    mode: "ask",
    allowedCommands: ["git status", "git diff", "git log", "ls", "dir", "pwd"],
    deniedCommands: [
      "rm\\s+-rf\\s+[/~]",
      "git\\s+push\\s+.*--force",
      "git\\s+reset\\s+--hard",
      "format\\s+[a-z]:",
      "mkfs",
      ":\\(\\)\\s*\\{",
    ],
  },
  retry: {},
  web: {},
  ui: {},
  trace: {},
} as const;
