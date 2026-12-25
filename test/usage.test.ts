import { describe, expect, it } from "vitest";
import { usageCost } from "../src/agent/agent.js";
import { fmtUsage } from "../src/cli/render.js";
import { anthropicUsage } from "../src/llm/anthropic.js";
import { openAiUsage } from "../src/llm/openai-compatible.js";
import { updateRatio } from "../src/llm/tokens.js";
import { addUsage, cacheHitRate, subtractUsage, totalInputTokens } from "../src/llm/types.js";
import { model } from "./helpers.js";

// eslint-disable-next-line no-control-regex
const strip =(s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("prompt-cache usage", () => {
  it("maps Anthropic's separate cache fields (input_tokens excludes them)", () => {
    const u = anthropicUsage({
      input_tokens: 50,
      output_tokens: 20,
      cache_read_input_tokens: 9000,
      cache_creation_input_tokens: 950,
    });
    expect(u).toEqual({ inputTokens: 50, outputTokens: 20, cacheReadTokens: 9000, cacheWriteTokens: 950 });
    expect(totalInputTokens(u)).toBe(10_000);
    expect(cacheHitRate(u)).toBeCloseTo(0.9);
  });

  it("leaves the cache fields out when Anthropic reports none", () => {
    expect(anthropicUsage({ input_tokens: 5, output_tokens: 1, cache_read_input_tokens: null })).toEqual({
      inputTokens: 5,
      outputTokens: 1,
    });
  });

  it("splits OpenAI-style cached_tokens out of prompt_tokens, so inputTokens means uncached everywhere", () => {
    expect(
      openAiUsage({
        prompt_tokens: 1000,
        completion_tokens: 30,
        prompt_tokens_details: { cached_tokens: 800 },
      }),
    ).toEqual({ inputTokens: 200, outputTokens: 30, cacheReadTokens: 800 });
    expect(openAiUsage({ prompt_tokens: 1000, completion_tokens: 30 })).toEqual({
      inputTokens: 1000,
      outputTokens: 30,
    });
    expect(openAiUsage(undefined)).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("adds and subtracts cache fields with the rest", () => {
    const a = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 100 };
    const b = { inputTokens: 5, outputTokens: 2, cacheWriteTokens: 50 };
    const sum = addUsage(a, b);
    expect(sum).toEqual({ inputTokens: 15, outputTokens: 3, cacheReadTokens: 100, cacheWriteTokens: 50 });
    expect(subtractUsage(sum, a)).toEqual(b);
  });

  it("charges cache reads and writes at their own prices, or at the input price when unset", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    };
    const priced = model("c", {
      inputCostPerMTok: 2,
      outputCostPerMTok: 10,
      cacheReadCostPerMTok: 0.2,
      cacheWriteCostPerMTok: 2.5,
    });
    expect(usageCost(usage, priced)).toBeCloseTo(2 + 10 + 0.2 + 2.5);
    const plain = model("p", { inputCostPerMTok: 2, outputCostPerMTok: 10 });
    expect(usageCost(usage, plain)).toBeCloseTo(2 + 10 + 2 + 2);
  });

  it("shows the total input and the hit rate", () => {
    expect(strip(fmtUsage({ inputTokens: 500, outputTokens: 300, cacheReadTokens: 9500 }))).toBe(
      "10k→300 tok · cache 95%",
    );
    expect(strip(fmtUsage({ inputTokens: 1200, outputTokens: 40 }))).not.toContain("cache");
  });
});

describe("updateRatio", () => {
  it("takes the first sample as it is, then moves gradually", () => {
    const first = updateRatio(undefined, 1000, 1200);
    expect(first).toBeCloseTo(1.2);
    const second = updateRatio(first, 1000, 1000);
    expect(second).toBeGreaterThan(1.0);
    expect(second).toBeLessThan(1.2);
  });

  it("converges on a steady ratio", () => {
    let r: number | undefined;
    for (let i = 0; i < 20; i++) r = updateRatio(r, 1000, 1300);
    expect(r).toBeCloseTo(1.3, 2);
  });

  it("ignores implausible samples (a server that leaves out its cached prefix) and empty ones", () => {
    expect(updateRatio(1.1, 10_000, 300)).toBe(1.1);
    expect(updateRatio(1.1, 1000, 5000)).toBe(1.1);
    expect(updateRatio(undefined, 1000, 0)).toBeUndefined();
    expect(updateRatio(1.1, 0, 100)).toBe(1.1);
  });
});
