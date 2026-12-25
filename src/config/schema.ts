import { z } from "zod";
import { BUDGETS, CAPABILITIES, COMPLEXITIES, LATENCIES, PRIVACY_LEVELS } from "../routing/types.js";

const skillLevel = z.number().int().min(1).max(5);

export const ProviderSchema = z.object({
  type: z.enum(["openai-compatible", "anthropic"]),
  /** Supports ${ENV_VAR} interpolation; a provider whose URL has an unset variable is skipped. */
  baseUrl: z.string().optional(),
  /** Name of the env var holding the API key (preferred). */
  apiKeyEnv: z.string().optional(),
  /** Literal key. Only honoured from your user config (~/.bee), never from a project's .bee/config.json. */
  apiKey: z.string().optional(),
  timeoutMs: z.number().int().positive().default(300_000),
  sendReasoningEffort: z.boolean().default(false),
  headers: z.record(z.string(), z.string()).optional(),
});

export const ModelSchema = z.object({
  provider: z.string(),
  model: z.string(),
  locality: z.enum(["local", "lan", "cloud"]),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().default(4096),
  speed: z.enum(["fast", "normal", "slow"]).default("normal"),
  skills: z.object(
    Object.fromEntries(CAPABILITIES.map((c) => [c, skillLevel])) as Record<
      (typeof CAPABILITIES)[number],
      typeof skillLevel
    >,
  ),
  toolCalling: z.enum(["native", "text", "none"]).default("native"),
  inputCostPerMTok: z.number().min(0).default(0),
  outputCostPerMTok: z.number().min(0).default(0),
  /** Unset = same as input (local models, providers without a cache discount). */
  cacheReadCostPerMTok: z.number().min(0).optional(),
  cacheWriteCostPerMTok: z.number().min(0).optional(),
  temperature: z.number().min(0).max(2).optional(),
  supportsEffort: z.boolean().default(false),
  enabled: z.boolean().default(true),
});

export const WebSearchSchema = z.object({
  provider: z.enum(["duckduckgo", "brave"]).default("duckduckgo"),
  /** Name of the env var holding the Brave API key (only used when provider is "brave"). */
  apiKeyEnv: z.string().default("BRAVE_API_KEY"),
});

export const WebSchema = z.object({
  /** Off by default: enabling it adds the web_search and web_fetch tools to the agent. */
  enabled: z.boolean().default(false),
  timeoutMs: z.number().int().positive().default(15_000),
  /** Maximum characters of a single page returned to the model. */
  maxChars: z.number().int().positive().default(20_000),
  /** When non-empty, web_fetch may only reach these domains and their subdomains. */
  allowedDomains: z.array(z.string()).default([]),
  blockedDomains: z.array(z.string()).default([]),
  // A function default because zod 4 uses `.default()` values as-is, without parsing them: the
  // lazy form guarantees the nested section is filled with the field defaults when absent.
  search: WebSearchSchema.default(() => WebSearchSchema.parse({})),
});

export const McpServerSchema = z.union([
  z.object({
    command: z.string(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    kind: z.enum(["read", "write", "execute"]).optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
    kind: z.enum(["read", "write", "execute"]).optional(),
    enabled: z.boolean().optional(),
  }),
]);

export const ConfigSchema = z.object({
  /**
   * The model every turn uses: an alias from `models`, or "auto" to let the router pick per turn.
   * When unset, the first enabled model whose provider is reachable.
   */
  model: z.string().optional(),
  providers: z.record(z.string(), ProviderSchema),
  /** Keyed by alias so user/project files can override a single model field without repeating the list. */
  models: z.record(z.string(), ModelSchema),
  /** Only used when `model` is "auto". */
  routing: z.object({
    classifier: z.enum(["heuristic", "llm"]).default("heuristic"),
    /** Model alias used by the llm classifier (must be local/lan). */
    classifierModel: z.string().optional(),
    defaults: z.object({
      latency: z.enum(LATENCIES).default("normal"),
      privacy: z.enum(PRIVACY_LEVELS).default("local-only"),
      budget: z.enum(BUDGETS).default("low"),
    }),
    policy: z
      .object({
        requiredSkill: z.object(
          Object.fromEntries(COMPLEXITIES.map((c) => [c, skillLevel])) as Record<
            (typeof COMPLEXITIES)[number],
            typeof skillLevel
          >,
        ),
        maxBlendedCostPerMTok: z.object({ low: z.number(), medium: z.number(), high: z.number() }),
        costWeight: z.object({ low: z.number(), medium: z.number(), high: z.number() }),
        maxContextFill: z.number().min(0.1).max(1),
      })
      .partial()
      .default({}),
  }),
  agent: z.object({
    maxIterations: z.number().int().positive().default(30),
    /** Hard stop for a single session's spend (cloud models). */
    maxCostUsd: z.number().min(0).default(2),
    toolOutputMaxChars: z.number().int().positive().default(20_000),
    commandTimeoutSeconds: z.number().int().positive().default(120),
    /** Shell for run_command, e.g. "pwsh" or "cmd.exe". Default: Git Bash on Windows if installed, else cmd.exe; /bin/sh elsewhere. */
    shell: z.string().optional(),
    /** Compact the conversation when it reaches this fraction of the model's context window. */
    compactAt: z.number().min(0.3).max(0.95).default(0.75),
    /**
     * Compact down to this fraction, well below `compactAt`, so the next compaction is many calls away: every
     * compaction rewrites the history and costs a full prompt-cache miss.
     */
    compactTo: z.number().min(0.1).max(0.9).default(0.45),
    /**
     * When compacting, the most tokens of recent messages kept verbatim (the rest is summarised). The
     * effective value is at most 25% of the model's usable window.
     */
    keepRecentTokens: z.number().int().positive().default(15_000),
  }),
  permissions: z.object({
    mode: z.enum(["ask", "accept-edits", "auto", "read-only"]).default("ask"),
    allowedCommands: z.array(z.string()).default([]),
    deniedCommands: z.array(z.string()).default([]),
  }),
  web: WebSchema,
  ui: z
    .object({
      /** Accent colour of the terminal UI: honey (#FFB000), orange (#FF8700) or yellow. */
      accent: z.enum(["honey", "orange", "yellow"]).default("honey"),
    })
    .default({ accent: "honey" }),
  retry: z.object({
    maxRetries: z.number().int().min(0).default(2),
    baseDelayMs: z.number().int().min(0).default(500),
    maxDelayMs: z.number().int().min(0).default(8000),
  }),
  mcpServers: z.record(z.string(), McpServerSchema).default({}),
  plugins: z.array(z.string()).default([]),
  trace: z.object({
    enabled: z.boolean().default(true),
    /** JSONL traces of every event; `~` is expanded. */
    dir: z.string().default("~/.bee/traces"),
  }),
});

export type BeeConfig = z.infer<typeof ConfigSchema>;
export type ProviderConfig = z.infer<typeof ProviderSchema>;
export type ModelConfig = z.infer<typeof ModelSchema>;
