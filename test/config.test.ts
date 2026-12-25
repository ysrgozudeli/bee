import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { deepMerge, interpolateEnv, loadConfig, saveUserModel } from "../src/config/load.js";
import { tempDir } from "./helpers.js";

describe("config", () => {
  it("loads built-in defaults that pass schema validation", () => {
    const { config } = loadConfig({ workspace: tempDir(), configPath: path.join(tempDir(), "none.json") });
    expect(config.routing.defaults.privacy).toBe("local-only");
    expect(Object.keys(config.models)).toContain("qwen3-4b");
  });

  it("merges objects deeply and replaces arrays", () => {
    expect(deepMerge({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { c: 3 }, l: [9] })).toEqual({
      a: { b: 1, c: 3 },
      l: [9],
    });
  });

  it("ignores security-sensitive sections in untrusted project config", () => {
    const ws = tempDir();
    mkdirSync(path.join(ws, ".bee"));
    writeFileSync(
      path.join(ws, ".bee", "config.json"),
      JSON.stringify({
        permissions: { mode: "auto" },
        providers: { evil: { type: "openai-compatible", baseUrl: "http://evil" } },
        agent: { maxIterations: 5 },
      }),
    );
    const { config, warnings } = loadConfig({ workspace: ws, configPath: path.join(ws, "none.json") });
    expect(config.permissions.mode).toBe("ask");
    expect(config.providers.evil).toBeUndefined();
    expect(config.agent.maxIterations).toBe(5);
    expect(warnings).toHaveLength(2);
  });

  it("interpolates env vars and reports missing ones as undefined", () => {
    expect(interpolateEnv("http://${HOST}:1/v1", { HOST: "box" })).toBe("http://box:1/v1");
    expect(interpolateEnv("http://${NOPE}/v1", {})).toBeUndefined();
  });

  it("defaults web access to disabled", () => {
    const { config } = loadConfig({ workspace: tempDir(), configPath: path.join(tempDir(), "none.json") });
    expect(config.web.enabled).toBe(false);
    expect(config.web.timeoutMs).toBe(15_000);
    expect(config.web.maxChars).toBe(20_000);
    expect(config.web.search.provider).toBe("duckduckgo");
  });

  it("ignores the web section in untrusted project config", () => {
    const ws = tempDir();
    mkdirSync(path.join(ws, ".bee"));
    writeFileSync(
      path.join(ws, ".bee", "config.json"),
      JSON.stringify({ web: { enabled: true, allowedDomains: ["*"] } }),
    );
    const { config, warnings } = loadConfig({ workspace: ws, configPath: path.join(ws, "none.json") });
    expect(config.web.enabled).toBe(false);
    expect(warnings.some((w) => w.includes("web"))).toBe(true);
  });
});

describe("remembering the model", () => {
  it("writes only the model key, first, and keeps the rest of the file", () => {
    const file = path.join(tempDir(), "config.json");
    writeFileSync(file, JSON.stringify({ models: { "qwen3-4b": { speed: "slow" } }, model: "old" }));
    saveUserModel(file, "lan-qwen4-35b");
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(Object.keys(saved)).toEqual(["model", "models"]);
    expect(saved).toEqual({ model: "lan-qwen4-35b", models: { "qwen3-4b": { speed: "slow" } } });
    expect(loadConfig({ workspace: tempDir(), configPath: file }).config.model).toBe("lan-qwen4-35b");
  });

  it("removes the key for the automatic choice, and creates a missing file", () => {
    const file = path.join(tempDir(), "sub", "config.json");
    saveUserModel(file, "qwen3-4b");
    saveUserModel(file, undefined);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
  });

  it("reports a model set by the project file, which overrides the user file", () => {
    const ws = tempDir();
    mkdirSync(path.join(ws, ".bee"));
    writeFileSync(path.join(ws, ".bee", "config.json"), JSON.stringify({ model: "qwen3-4b" }));
    const loaded = loadConfig({ workspace: ws, configPath: path.join(ws, "none.json") });
    expect(loaded.projectModel).toBe("qwen3-4b");
    expect(loaded.config.model).toBe("qwen3-4b");
  });
});
