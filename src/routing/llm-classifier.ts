import type { LlmProvider } from "../llm/types.js";
import {
  HeuristicClassifier,
  TOOL_OUTPUT_RESERVE,
  type ClassificationInput,
  type TaskClassifier,
} from "./classifier.js";
import {
  CAPABILITIES,
  COMPLEXITIES,
  type Capability,
  type Complexity,
  type ModelProfile,
  type TaskProfile,
} from "./types.js";

const INSTRUCTIONS = `You classify software-engineering requests for a model router.
Reply with ONLY a JSON object, no prose:
{"complexity": "low" | "medium" | "high", "capabilities": ["general" | "coding" | "reasoning" | "architecture", ...]}
- low: single small edit, lookup or question. medium: a feature or bug fix touching a few files.
- high: multi-file design work, large refactors, architecture, or deep debugging.
- capabilities: the skills the task mainly needs (1-3 entries).`;

/**
 * Uses a small, fast, *local* model to judge complexity/capabilities, which catches nuance the keyword
 * heuristic misses. Latency/privacy/budget still come from the heuristic (they are user policy, not
 * something a model should decide). Any failure falls back to the heuristic result.
 */
export class LlmClassifier implements TaskClassifier {
  readonly name = "llm";
  private readonly heuristic = new HeuristicClassifier();

  constructor(
    private readonly provider: LlmProvider,
    private readonly model: ModelProfile,
    private readonly timeoutMs = 20_000,
  ) {
    if (model.locality === "cloud") {
      // The classifier sees every prompt before privacy is decided, so it must never be a cloud model.
      throw new Error(`classifier model "${model.name}" must be local or lan, not cloud`);
    }
  }

  async classify(input: ClassificationInput): Promise<TaskProfile> {
    const base = await this.heuristic.classify(input);
    try {
      const res = await this.provider.chat({
        model: this.model.model,
        messages: [
          { role: "system", content: INSTRUCTIONS },
          { role: "user", content: input.prompt.slice(0, 4000) },
        ],
        tools: [],
        maxOutputTokens: 1024,
        temperature: 0,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const parsed = parseVerdict(res.message.content);
      if (!parsed)
        return { ...base, signals: [...base.signals, "llm classifier: unparseable reply, used heuristic"] };

      const o = input.overrides ?? {};
      const complexity = o.complexity ?? parsed.complexity;
      const capabilities = o.capabilities?.length ? o.capabilities : parsed.capabilities;
      return {
        ...base,
        complexity,
        capabilities,
        // Recompute the expected growth for the (possibly different) complexity.
        expectedContextTokens: base.contextTokens + TOOL_OUTPUT_RESERVE[complexity],
        signals: [
          ...base.signals,
          `llm classifier (${this.model.name}): ${complexity}, ${capabilities.join("+")}`,
        ],
      };
    } catch (err) {
      return {
        ...base,
        signals: [...base.signals, `llm classifier failed (${(err as Error).message}), used heuristic`],
      };
    }
  }
}

function parseVerdict(text: string): { complexity: Complexity; capabilities: Capability[] } | undefined {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  try {
    const obj = JSON.parse(match[0]) as { complexity?: unknown; capabilities?: unknown };
    const complexity = COMPLEXITIES.find((c) => c === obj.complexity);
    const capabilities = Array.isArray(obj.capabilities)
      ? CAPABILITIES.filter((c) => (obj.capabilities as unknown[]).includes(c))
      : [];
    if (!complexity) return undefined;
    return { complexity, capabilities: capabilities.length ? capabilities : ["general"] };
  } catch {
    return undefined;
  }
}
