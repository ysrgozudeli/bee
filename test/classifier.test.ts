import { describe, expect, it } from "vitest";
import { HeuristicClassifier } from "../src/routing/classifier.js";

const c = new HeuristicClassifier();
const base = {
  conversationTokens: 1000,
  outputReserve: 1000,
  defaults: { latency: "normal", privacy: "cloud-allowed", budget: "medium" } as const,
};

describe("HeuristicClassifier", () => {
  it("classifies a typo fix as low-complexity coding", async () => {
    const t = await c.classify({ ...base, prompt: "fix the typo in README.md" });
    expect(t.complexity).toBe("low");
    expect(t.capabilities).toContain("coding");
  });

  it("classifies a redesign as high-complexity architecture", async () => {
    const t = await c.classify({
      ...base,
      prompt:
        "Redesign the architecture of the whole project and migrate the storage layer across all modules",
    });
    expect(t.complexity).toBe("high");
    expect(t.capabilities).toContain("architecture");
  });

  it("tightens privacy when the prompt mentions secrets, never loosens it", async () => {
    const t = await c.classify({ ...base, prompt: "rotate the API key stored in .env" });
    expect(t.privacy).toBe("local-only");
    expect(t.signals.join()).toMatch(/privacy/);
  });

  it("lets explicit overrides win", async () => {
    const t = await c.classify({
      ...base,
      prompt: "fix the typo",
      overrides: { complexity: "high", capabilities: ["reasoning"] },
    });
    expect(t.complexity).toBe("high");
    expect(t.capabilities).toEqual(["reasoning"]);
  });

  it("includes conversation and reserves in the context estimate", async () => {
    const t = await c.classify({ ...base, prompt: "hello" });
    expect(t.contextTokens).toBeGreaterThan(base.conversationTokens + base.outputReserve);
  });
});
