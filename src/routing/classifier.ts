import { estimateTextTokens } from "../llm/tokens.js";
import type { Capability, Complexity, CostBudget, Latency, Privacy, TaskProfile } from "./types.js";

export interface ClassificationInput {
  prompt: string;
  /** Tokens already in the conversation (system prompt, tools, history). */
  conversationTokens: number;
  /** Session defaults chosen by the user (CLI flags / config). */
  defaults: { latency: Latency; privacy: Privacy; budget: CostBudget };
  /** Explicit user overrides always win over inference. */
  overrides?: Partial<Pick<TaskProfile, "complexity" | "capabilities" | "latency" | "privacy" | "budget">>;
  /** Tokens reserved for the model's answer. */
  outputReserve: number;
}

/** Strategy interface: swap the heuristic for an LLM-based or learned classifier without touching the agent. */
export interface TaskClassifier {
  readonly name: string;
  classify(input: ClassificationInput): Promise<TaskProfile>;
}

const has = (text: string, words: readonly string[]) => words.filter((w) => text.includes(w));

const HIGH_MARKERS = [
  "architecture",
  "redesign",
  "from scratch",
  "entire",
  "whole project",
  "whole codebase",
  "across the",
  "migrate",
  "migration",
  "end-to-end",
  "multiple files",
  "all files",
  "overhaul",
  "framework",
  "mimari",
  "baştan",
  "tüm proje",
];
const LOW_MARKERS = [
  "typo",
  "rename",
  "small",
  "quick",
  "one line",
  "one-line",
  "comment",
  "format",
  "what is",
  "list the",
  "show me",
  "print",
  "küçük",
  "hızlı",
];
const CAPABILITY_MARKERS: Record<Exclude<Capability, "general">, readonly string[]> = {
  coding: [
    "implement",
    "write",
    "add ",
    "fix",
    "function",
    "class",
    "method",
    "test",
    "code",
    "refactor",
    "bug",
    "compile",
    "endpoint",
    "script",
    ".ts",
    ".js",
    ".java",
    ".py",
    ".go",
    "```",
    "kod",
    "yaz",
    "düzelt",
  ],
  reasoning: [
    "why",
    "debug",
    "explain",
    "analy",
    "root cause",
    "investigate",
    "compare",
    "trade-off",
    "tradeoff",
    "stack trace",
    "exception",
    "error",
    "fails",
    "failing",
    "neden",
    "açıkla",
    "hata",
  ],
  architecture: [
    "architecture",
    "design",
    "structure",
    "module",
    "scalab",
    "pattern",
    "interface",
    "boundar",
    "dependency",
    "layer",
    "system",
    "mimari",
    "tasarım",
  ],
};
const FAST_MARKERS = ["quick", "quickly", "asap", "fast", "hızlı", "hemen"];
const SENSITIVE_MARKERS = [
  "password",
  "secret",
  "api key",
  "apikey",
  "token",
  ".env",
  "credential",
  "private key",
  "confidential",
  "customer data",
  "personal data",
  "pii",
  "şifre",
  "gizli",
];
/** Expected extra context from tool output during the task, by complexity. */
export const TOOL_OUTPUT_RESERVE: Record<Complexity, number> = { low: 2_000, medium: 6_000, high: 12_000 };

/**
 * Transparent keyword/length heuristic. Fast, free, deterministic and explainable: every decision is
 * recorded in `signals`. Its weak spot is nuance, which is what the LLM classifier is for.
 */
export class HeuristicClassifier implements TaskClassifier {
  readonly name = "heuristic";

  async classify(input: ClassificationInput): Promise<TaskProfile> {
    const text = input.prompt.toLowerCase();
    const signals: string[] = [];

    // --- complexity ---
    let points = 0;
    const high = has(text, HIGH_MARKERS);
    const low = has(text, LOW_MARKERS);
    if (high.length) {
      points += Math.min(2, high.length) * 1.5;
      signals.push(`complexity+: ${high.join(", ")}`);
    }
    if (low.length) {
      points -= Math.min(2, low.length);
      signals.push(`complexity-: ${low.join(", ")}`);
    }
    const files = new Set(text.match(/[\w./-]+\.[a-z]{1,5}\b/g) ?? []);
    if (files.size >= 3) {
      points += 1;
      signals.push(`${files.size} files mentioned`);
    }
    if (input.prompt.length > 600) {
      points += 1;
      signals.push("long request");
    } else if (input.prompt.length < 60) {
      points -= 0.5;
      signals.push("short request");
    }
    let complexity: Complexity = points >= 2 ? "high" : points <= -1 ? "low" : "medium";

    // --- capabilities ---
    let capabilities: Capability[] = [];
    for (const [cap, words] of Object.entries(CAPABILITY_MARKERS) as Array<[Capability, readonly string[]]>) {
      const hits = has(text, words);
      if (hits.length) {
        capabilities.push(cap);
        signals.push(`${cap}: ${hits.slice(0, 4).join(", ")}`);
      }
    }
    if (capabilities.length === 0) capabilities = ["general"];

    // --- latency / privacy / budget (user defaults, adjusted by the prompt) ---
    let latency = input.defaults.latency;
    if (has(text, FAST_MARKERS).length && latency !== "fast") {
      latency = "fast";
      signals.push("latency: prompt asks for speed");
    }
    let privacy = input.defaults.privacy;
    const sensitive = has(text, SENSITIVE_MARKERS);
    if (sensitive.length && privacy !== "local-only") {
      // Privacy can only ever be tightened automatically, never relaxed.
      privacy = "local-only";
      signals.push(`privacy: sensitive terms (${sensitive.join(", ")}) → local-only`);
    }
    let budget = input.defaults.budget;

    // --- explicit overrides ---
    const o = input.overrides ?? {};
    if (o.complexity) complexity = o.complexity;
    if (o.capabilities?.length) capabilities = o.capabilities;
    if (o.latency) latency = o.latency;
    if (o.privacy) privacy = o.privacy;
    if (o.budget) budget = o.budget;

    const contextTokens = input.conversationTokens + estimateTextTokens(input.prompt) + input.outputReserve;
    const expectedContextTokens = contextTokens + TOOL_OUTPUT_RESERVE[complexity];

    return {
      complexity,
      capabilities,
      contextTokens,
      expectedContextTokens,
      latency,
      privacy,
      budget,
      signals,
    };
  }
}
