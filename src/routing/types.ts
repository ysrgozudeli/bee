/**
 * Routing vocabulary. A task is described by a TaskProfile (what the work needs) and every model by a
 * ModelProfile (what it offers). The router matches the two.
 *
 *  | Criterion            | Values                              | Kind of constraint        |
 *  |----------------------|-------------------------------------|---------------------------|
 *  | Complexity           | low / medium / high                 | soft (skill level needed) |
 *  | Capability required  | general, coding, reasoning, arch.   | soft (skill per area)     |
 *  | Context size         | estimated tokens                    | HARD (must fit window)    |
 *  | Latency requirement  | fast / normal                       | soft                      |
 *  | Privacy              | local-only / cloud-allowed          | HARD                      |
 *  | Cost budget          | low / medium / high                 | HARD ceiling + soft cost  |
 */

export const COMPLEXITIES = ["low", "medium", "high"] as const;
export type Complexity = (typeof COMPLEXITIES)[number];

export const CAPABILITIES = ["general", "coding", "reasoning", "architecture"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const LATENCIES = ["fast", "normal"] as const;
export type Latency = (typeof LATENCIES)[number];

export const PRIVACY_LEVELS = ["local-only", "cloud-allowed"] as const;
export type Privacy = (typeof PRIVACY_LEVELS)[number];

export const BUDGETS = ["low", "medium", "high"] as const;
export type CostBudget = (typeof BUDGETS)[number];

/** Where a model runs. "lan" = a machine on your private network; both local and lan satisfy local-only. */
export type Locality = "local" | "lan" | "cloud";

/** Model speed class, used against the latency requirement. */
export type Speed = "fast" | "normal" | "slow";

/** How the model emits tool calls: through the API ("native") or as JSON in its text ("text"). */
export type ToolCallingMode = "native" | "text" | "none";

/** Skill per capability on a 1..5 scale (1 = weak, 5 = frontier). */
export type SkillMap = Record<Capability, number>;

export interface ModelProfile {
  /** Alias used in config/CLI, e.g. "qwen3-4b". */
  name: string;
  provider: string;
  /** Provider-specific model id. */
  model: string;
  locality: Locality;
  contextWindow: number;
  maxOutputTokens: number;
  speed: Speed;
  skills: SkillMap;
  toolCalling: ToolCallingMode;
  /** USD per million tokens. 0 for local models. */
  inputCostPerMTok: number;
  outputCostPerMTok: number;
  /** Price of input read from the prompt cache; unset = `inputCostPerMTok`. */
  cacheReadCostPerMTok?: number;
  /** Price of input written to the prompt cache; unset = `inputCostPerMTok`. */
  cacheWriteCostPerMTok?: number;
  /** Omit for models that reject sampling params. */
  temperature?: number;
  /** Whether the model understands the abstract effort hint. */
  supportsEffort: boolean;
  enabled: boolean;
}

export interface TaskProfile {
  complexity: Complexity;
  capabilities: Capability[];
  /** Tokens that must fit right now: conversation + prompt + room for the answer (HARD constraint). */
  contextTokens: number;
  /** contextTokens + the tool output the task is expected to add (SOFT: compaction can absorb it). */
  expectedContextTokens: number;
  latency: Latency;
  privacy: Privacy;
  budget: CostBudget;
  /** Human-readable explanation of how the profile was derived (shown by `bee route`). */
  signals: string[];
}

export interface CandidateEvaluation {
  model: ModelProfile;
  eligible: boolean;
  score: number;
  /** Why it scored what it did, or why it was rejected. */
  reasons: string[];
}

export interface RoutingDecision {
  task: TaskProfile;
  chosen: ModelProfile;
  /** Ranked eligible alternatives, used when the chosen model fails. */
  fallbacks: ModelProfile[];
  evaluations: CandidateEvaluation[];
  /** True when no eligible model meets the required skill level (best effort under constraints). */
  degraded: boolean;
  warnings: string[];
  /** Set when the previous turn's model was considered: whether it was kept and why (sticky routing). */
  continuity?: RoutingContinuity;
}

/** What the router knows about the previous turn, so it can keep the same model (and its prompt cache). */
export interface PreviousRoute {
  model: string;
  task: Pick<TaskProfile, "complexity" | "capabilities">;
}

export interface RoutingContinuity {
  previous: string;
  kept: boolean;
  /** Why the previous model was kept or why the router switched away from it. */
  reason: string;
}

export class NoEligibleModelError extends Error {
  constructor(
    message: string,
    readonly evaluations: CandidateEvaluation[],
  ) {
    super(message);
    this.name = "NoEligibleModelError";
  }
}
