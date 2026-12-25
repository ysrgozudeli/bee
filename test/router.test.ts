import { describe, expect, it } from "vitest";
import { ModelRouter } from "../src/routing/router.js";
import { NoEligibleModelError, type TaskProfile } from "../src/routing/types.js";
import { model } from "./helpers.js";

const task = (over: Partial<TaskProfile> = {}): TaskProfile => ({
  complexity: "medium",
  capabilities: ["coding"],
  contextTokens: 5_000,
  expectedContextTokens: 9_000,
  latency: "normal",
  privacy: "local-only",
  budget: "low",
  signals: [],
  ...over,
});

const small = model("small", {
  speed: "fast",
  contextWindow: 16_000,
  skills: { general: 2, coding: 2, reasoning: 2, architecture: 1 },
});
const lan = model("lan", {
  locality: "lan",
  skills: { general: 4, coding: 4, reasoning: 4, architecture: 3 },
});
const haiku = model("haiku", {
  locality: "cloud",
  contextWindow: 1e6,
  speed: "fast",
  inputCostPerMTok: 0.1,
  outputCostPerMTok: 0.5,
  skills: { general: 4, coding: 4, reasoning: 4, architecture: 3 },
});
const opus = model("opus", {
  locality: "cloud",
  contextWindow: 1e6,
  inputCostPerMTok: 4,
  outputCostPerMTok: 20,
  skills: { general: 5, coding: 5, reasoning: 5, architecture: 5 },
});
const router = new ModelRouter([small, lan, haiku, opus]);

describe("ModelRouter", () => {
  it("never routes a local-only task to a cloud model", () => {
    const d = router.route(task({ complexity: "high", capabilities: ["architecture"] }));
    expect(d.chosen.locality).not.toBe("cloud");
    expect(d.evaluations.find((e) => e.model.name === "opus")?.reasons[0]).toMatch(/privacy/);
  });

  it("prefers the small fast model for low-complexity work", () => {
    expect(router.route(task({ complexity: "low", latency: "fast" })).chosen.name).toBe("small");
  });

  it("uses the stronger LAN model for medium work", () => {
    expect(router.route(task()).chosen.name).toBe("lan");
  });

  it("enforces the context window as a hard constraint", () => {
    const d = router.route(task({ complexity: "low", contextTokens: 20_000 }));
    expect(d.chosen.name).not.toBe("small");
  });

  it("enforces the budget ceiling", () => {
    const d = router.route(
      task({ complexity: "high", capabilities: ["architecture"], privacy: "cloud-allowed", budget: "low" }),
    );
    expect(d.evaluations.find((e) => e.model.name === "opus")?.eligible).toBe(false);
    expect(
      router.route(
        task({
          complexity: "high",
          capabilities: ["architecture"],
          privacy: "cloud-allowed",
          budget: "high",
        }),
      ).chosen.name,
    ).toBe("opus");
  });

  it("flags degraded routing when nothing meets the skill bar", () => {
    const d = router.route(task({ complexity: "high", capabilities: ["architecture"] }));
    expect(d.degraded).toBe(true);
    expect(d.warnings[0]).toMatch(/cloud/);
  });

  it("skips unavailable providers and orders fallbacks by score", () => {
    const r = new ModelRouter([
      small,
      model("lan2", { provider: "lan", locality: "lan", skills: lan.skills }),
    ]);
    const d = r.route(task(), { unavailableProviders: new Map([["lan", "is unreachable"]]) });
    expect(d.chosen.name).toBe("small");
    expect(d.fallbacks).toHaveLength(0);
  });

  it("throws when no model satisfies the hard constraints", () => {
    expect(() => router.route(task({ contextTokens: 5_000_000 }))).toThrow(NoEligibleModelError);
  });
});

describe("sticky routing", () => {
  const prev = (name: string, t: TaskProfile = task()) => ({
    model: name,
    task: { complexity: t.complexity, capabilities: t.capabilities },
  });

  it("adds no continuity info without a previous route", () => {
    expect(router.route(task()).continuity).toBeUndefined();
  });

  it("keeps the previous model while the task profile is unchanged", () => {
    // "lan" scores best for this task, but "small" answered last turn and is still eligible.
    const d = router.route(task(), { previous: prev("small") });
    expect(d.chosen.name).toBe("small");
    expect(d.continuity).toMatchObject({ previous: "small", kept: true });
    expect(d.fallbacks.map((m) => m.name)).toEqual(["lan"]);
  });

  it("treats capabilities as a set when comparing profiles", () => {
    const t = task({ capabilities: ["coding", "reasoning"] });
    const d = router.route(t, { previous: prev("small", task({ capabilities: ["reasoning", "coding"] })) });
    expect(d.chosen.name).toBe("small");
  });

  it("switches when the task profile changes, and says why", () => {
    const d = router.route(task(), { previous: prev("small", task({ complexity: "low" })) });
    expect(d.chosen.name).toBe("lan");
    expect(d.continuity).toMatchObject({ previous: "small", kept: false });
    expect(d.continuity?.reason).toMatch(/low coding → medium coding/);
    expect(d.fallbacks.map((m) => m.name)).toEqual(["small"]);
  });

  it("keeps the model when the profile changed but it is still the best", () => {
    const d = router.route(task(), { previous: prev("lan", task({ complexity: "low" })) });
    expect(d.chosen.name).toBe("lan");
    expect(d.continuity?.kept).toBe(true);
  });

  it("switches when the previous model no longer fits the context window", () => {
    const d = router.route(task({ contextTokens: 20_000 }), { previous: prev("small") });
    expect(d.chosen.name).toBe("lan");
    expect(d.continuity).toMatchObject({ previous: "small", kept: false });
    expect(d.continuity?.reason).toMatch(/context/);
  });

  it("switches when the previous model is no longer configured", () => {
    const d = router.route(task(), { previous: prev("gone") });
    expect(d.chosen.name).toBe("lan");
    expect(d.continuity?.reason).toMatch(/no longer configured/);
  });

  it("reports degraded against the kept model, not the top scorer", () => {
    const d = router.route(task(), { previous: prev("small") });
    expect(d.degraded).toBe(true);
    expect(d.warnings[0]).toMatch(/"small"/);
  });
});
