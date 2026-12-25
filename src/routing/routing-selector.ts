import type { ModelSelection, ModelSelector, SelectionInput } from "../agent/model-selector.js";
import type { Effort } from "../llm/types.js";
import type { TaskClassifier } from "./classifier.js";
import type { ModelRouter } from "./router.js";
import type { Complexity, CostBudget, Latency, Privacy } from "./types.js";

export interface RoutingDefaults {
  latency: Latency;
  privacy: Privacy;
  budget: CostBudget;
}

const EFFORT_BY_COMPLEXITY: Record<Complexity, Effort> = { low: "low", medium: "medium", high: "high" };

/**
 * `--model auto`: classify the prompt, then let the multi-criteria router pick a model. Optional; bee
 * uses a fixed model unless the user selects "auto".
 */
export class RoutingSelector implements ModelSelector {
  readonly name = "router";
  /** Session routing preferences; `/privacy`, `/budget` and `/latency` change them mid-session. */
  readonly defaults: RoutingDefaults;

  constructor(
    private readonly classifier: TaskClassifier,
    private readonly router: ModelRouter,
    defaults: RoutingDefaults,
  ) {
    this.defaults = { ...defaults };
  }

  async select(input: SelectionInput): Promise<Omit<ModelSelection, "selected">> {
    const task = await this.classifier.classify({
      prompt: input.prompt,
      conversationTokens: input.conversationTokens,
      defaults: this.defaults,
      outputReserve: 4096,
      ...(input.hints ? { overrides: input.hints } : {}),
    });
    // Sticky routing needs the previous task profile, which only a routed turn has.
    const prevTask = input.previous?.selection.decision?.task;
    const decision = this.router.route(task, {
      unavailableProviders: input.unavailableProviders,
      ...(input.previous && prevTask
        ? {
            previous: {
              model: input.previous.model,
              task: { complexity: prevTask.complexity, capabilities: prevTask.capabilities },
            },
          }
        : {}),
    });
    const c = decision.continuity;
    return {
      model: decision.chosen,
      fallbacks: decision.fallbacks,
      effort: EFFORT_BY_COMPLEXITY[task.complexity],
      ...(c && !c.kept ? { reason: `switched from ${c.previous}: ${c.reason}` } : {}),
      decision,
    };
  }
}
