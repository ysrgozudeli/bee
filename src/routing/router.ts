import {
  NoEligibleModelError,
  type CandidateEvaluation,
  type Complexity,
  type CostBudget,
  type ModelProfile,
  type PreviousRoute,
  type RoutingContinuity,
  type RoutingDecision,
  type TaskProfile,
} from "./types.js";

/** Tunable knobs. Defaults are deliberately simple so the scoring stays explainable. */
export interface RoutingPolicy {
  /** Minimum skill (1..5) a model needs in each required capability, by task complexity. */
  requiredSkill: Record<Complexity, number>;
  /** Hard ceiling on blended $/MTok, by budget. Use a large number for "no ceiling". */
  maxBlendedCostPerMTok: Record<CostBudget, number>;
  /** How strongly cost pulls the score down, by budget. */
  costWeight: Record<CostBudget, number>;
  /** Fraction of the context window we allow a request to use (headroom for the answer). */
  maxContextFill: number;
}

export const DEFAULT_POLICY: RoutingPolicy = {
  requiredSkill: { low: 2, medium: 3, high: 4 },
  maxBlendedCostPerMTok: { low: 1, medium: 6, high: 1_000_000 },
  costWeight: { low: 2, medium: 1, high: 0.3 },
  maxContextFill: 0.85,
};

export interface RouteOptions {
  /** Providers known to be down, with the reason (e.g. "unreachable", "not configured"). */
  unavailableProviders?: ReadonlyMap<string, string>;
  /** Model aliases to skip. */
  exclude?: ReadonlySet<string>;
  /**
   * The previous turn's route. Sticky routing keeps that model while the task profile (complexity and
   * capabilities) is unchanged and the model is still eligible, because switching re-sends the whole
   * conversation uncached.
   */
  previous?: PreviousRoute;
}

/** Agents are input-heavy (history is re-sent each turn): weight input 3:1 over output. */
export const blendedCost = (m: ModelProfile): number => (m.inputCostPerMTok * 3 + m.outputCostPerMTok) / 4;

/**
 * Multi-criteria router.
 *
 * 1. HARD filters  - privacy, enabled/tool support, provider reachable, context fits, budget ceiling.
 * 2. SOFT scoring  - capability fit vs. complexity, latency, cost, context headroom, locality tie-break.
 * 3. Rank          - best score wins; the rest become the fallback chain.
 * 4. Stick         - with a previous route, keep its model unless the task profile changed or it is no
 *                    longer eligible.
 *
 * Pure and deterministic: no I/O, so it is trivial to unit-test and to explain (`bee route`).
 */
export class ModelRouter {
  constructor(
    private readonly models: readonly ModelProfile[],
    private readonly policy: RoutingPolicy = DEFAULT_POLICY,
  ) {}

  route(task: TaskProfile, opts: RouteOptions = {}): RoutingDecision {
    const evaluations = this.models.map((m) => this.evaluate(m, task, opts));
    const eligible = evaluations.filter((e) => e.eligible).sort((a, b) => b.score - a.score);

    if (eligible.length === 0) {
      const why = evaluations.map((e) => `  - ${e.model.name}: ${e.reasons[0]}`).join("\n");
      throw new NoEligibleModelError(`no model satisfies the hard constraints:\n${why}`, evaluations);
    }

    const { pick, continuity } = this.stick(eligible, evaluations, task, opts.previous);
    const best = pick;
    const required = this.policy.requiredSkill[task.complexity];
    const weakest = Math.min(...task.capabilities.map((c) => best.model.skills[c]));
    const degraded = weakest < required;
    const warnings: string[] = [];
    if (degraded) {
      warnings.push(
        `no eligible model reaches skill ${required} for a ${task.complexity}-complexity task; ` +
          `using best available "${best.model.name}" (skill ${weakest}). ` +
          (task.privacy === "local-only"
            ? "Allowing cloud models may help."
            : "Raising the budget may help."),
      );
    }

    return {
      task,
      chosen: best.model,
      fallbacks: eligible.filter((e) => e !== best).map((e) => e.model),
      evaluations: [...evaluations].sort(
        (a, b) => Number(b.eligible) - Number(a.eligible) || b.score - a.score,
      ),
      degraded,
      warnings,
      ...(continuity ? { continuity } : {}),
    };
  }

  /** Sticky routing: decide whether the previous turn's model should answer this turn too. */
  private stick(
    eligible: CandidateEvaluation[],
    evaluations: CandidateEvaluation[],
    task: TaskProfile,
    previous: PreviousRoute | undefined,
  ): { pick: CandidateEvaluation; continuity?: RoutingContinuity } {
    const best = eligible[0]!;
    if (!previous) return { pick: best };
    const prev = previous.model;
    const switched = (reason: string) => ({
      pick: best,
      continuity: { previous: prev, kept: false, reason },
    });
    const kept = (pick: CandidateEvaluation, reason: string) => ({
      pick,
      continuity: { previous: prev, kept: true, reason },
    });

    const prevEval = evaluations.find((e) => e.model.name === prev);
    if (!prevEval) return switched(`"${prev}" is no longer configured`);
    if (!prevEval.eligible) return switched(`"${prev}" ${prevEval.reasons[0]}`);
    if (!sameProfile(previous.task, task)) {
      const reason = `task changed (${profileLabel(previous.task)} → ${profileLabel(task)})`;
      return prevEval === best ? kept(best, `best model for the new task; ${reason}`) : switched(reason);
    }
    return kept(prevEval, "same task profile as the previous turn");
  }

  private evaluate(m: ModelProfile, task: TaskProfile, opts: RouteOptions): CandidateEvaluation {
    const reject = (reason: string): CandidateEvaluation => ({
      model: m,
      eligible: false,
      score: -Infinity,
      reasons: [reason],
    });

    // ---- hard constraints ----
    if (!m.enabled) return reject("disabled in config");
    if (opts.exclude?.has(m.name)) return reject("excluded (failed earlier in this turn)");
    if (m.toolCalling === "none") return reject("cannot call tools");
    if (task.privacy === "local-only" && m.locality === "cloud")
      return reject("privacy: task is local-only, model is cloud");
    const down = opts.unavailableProviders?.get(m.provider);
    if (down) return reject(`provider "${m.provider}" ${down}`);
    const usableWindow = Math.floor(m.contextWindow * this.policy.maxContextFill);
    if (task.contextTokens > usableWindow) {
      return reject(`context: needs ≈${task.contextTokens} tokens, usable window ${usableWindow}`);
    }
    const cost = blendedCost(m);
    const ceiling = this.policy.maxBlendedCostPerMTok[task.budget];
    if (cost > ceiling)
      return reject(`budget: $${cost.toFixed(2)}/MTok exceeds ${task.budget} ceiling $${ceiling}/MTok`);

    // ---- soft scoring ----
    const reasons: string[] = [];
    let score = 0;

    const required = this.policy.requiredSkill[task.complexity];
    let fit = 0;
    for (const cap of task.capabilities) {
      const gap = m.skills[cap] - required;
      // Meeting the bar earns 10; exceeding it costs a little (don't use a sledgehammer for a nail);
      // missing it costs a lot per level.
      const s = gap >= 0 ? 10 - 1.5 * gap : -12 * -gap;
      fit += s;
      reasons.push(`${cap}: skill ${m.skills[cap]} vs need ${required} → ${fmt(s)}`);
    }
    fit /= task.capabilities.length;
    score += fit;

    const latency =
      task.latency === "fast"
        ? { fast: 4, normal: 0, slow: -6 }[m.speed]
        : { fast: 0.5, normal: 0, slow: -2 }[m.speed];
    score += latency;
    reasons.push(`latency(${task.latency}) vs speed ${m.speed} → ${fmt(latency)}`);

    const costPenalty = -this.policy.costWeight[task.budget] * cost;
    score += costPenalty;
    reasons.push(`cost $${cost.toFixed(2)}/MTok (budget ${task.budget}) → ${fmt(costPenalty)}`);

    if (task.expectedContextTokens > usableWindow) {
      score -= 4;
      reasons.push(
        `expected growth ≈${task.expectedContextTokens} tokens exceeds window (will compact) → -4`,
      );
    } else if (task.expectedContextTokens > usableWindow * 0.7) {
      score -= 2;
      reasons.push("expected context close to window → -2");
    }

    const locality = { local: 1, lan: 0.5, cloud: 0 }[m.locality];
    if (locality) {
      score += locality;
      reasons.push(`locality ${m.locality} → +${locality}`);
    }
    if (m.toolCalling === "native") {
      score += 1;
      reasons.push("native tool calling → +1");
    }

    return { model: m, eligible: true, score, reasons };
  }
}

const sameProfile = (a: PreviousRoute["task"], b: PreviousRoute["task"]): boolean =>
  a.complexity === b.complexity &&
  a.capabilities.length === b.capabilities.length &&
  a.capabilities.every((c) => b.capabilities.includes(c));

const profileLabel = (t: PreviousRoute["task"]) => `${t.complexity} ${t.capabilities.join("+")}`;

const fmt = (n: number) => (n >= 0 ? `+${n.toFixed(1)}` : n.toFixed(1));
