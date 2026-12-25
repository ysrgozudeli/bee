import type { Effort } from "../llm/types.js";
import type { ModelProfile, RoutingDecision, TaskProfile } from "../routing/types.js";

/** The selection value that hands the choice to a `ModelSelector` (`--model auto`, `/model auto`). */
export const AUTO = "auto";

/** Which model answers a turn, and how it was picked. */
export interface ModelSelection {
  /** What the user selected: a model alias, or "auto". */
  selected: string;
  /** The model that will answer (for a fixed selection, the same alias). */
  model: ModelProfile;
  /** Tried in order when `model`'s provider fails. Empty for a fixed model. */
  fallbacks: ModelProfile[];
  /** Effort hint for models that support it; omitted means the provider's default. */
  effort?: Effort;
  /** Why the selector picked this model (shown next to the model name). */
  reason?: string;
  /** The full routing table, when the selector is the multi-criteria router. */
  decision?: RoutingDecision;
}

/** Routing hints from CLI flags; only a selector uses them. */
export type SelectionHints = Partial<
  Pick<TaskProfile, "complexity" | "capabilities" | "latency" | "privacy" | "budget">
>;

export interface SelectionInput {
  prompt: string;
  /** Tokens already in the conversation (system prompt, tools, history). */
  conversationTokens: number;
  /** Providers known to be down, with the reason. */
  unavailableProviders: ReadonlyMap<string, string>;
  /** The previous turn: its selection and the model that actually answered it. */
  previous?: { model: string; selection: ModelSelection };
  hints?: SelectionHints;
}

/**
 * Picks the model for a turn when the user selected "auto". Called once per user prompt; the agent then
 * keeps that model for the whole tool loop. The multi-criteria router is one implementation
 * (`RoutingSelector`); anything else (a plugin, a fixed rule) can implement this too.
 */
export interface ModelSelector {
  readonly name: string;
  select(input: SelectionInput): Promise<Omit<ModelSelection, "selected">>;
}
