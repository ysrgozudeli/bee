import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "./defaults.js";
import { ConfigSchema, type BeeConfig } from "./schema.js";

export interface LoadedConfig {
  config: BeeConfig;
  /** Files that contributed, lowest precedence first. */
  sources: string[];
  warnings: string[];
  /** The user config file (written by `/model` to remember the choice). */
  userFile: string;
  /** `model` set by the workspace's `.bee/config.json`; it overrides the user file. */
  projectModel?: string;
}

/**
 * Sections a project-level `.bee/config.json` may NOT set. A cloned repository is untrusted input: letting
 * it redirect providers (exfiltrate code to another server), start MCP servers or load plugins (run
 * arbitrary code), loosen permissions, or open a network channel (web access) would turn "open a repo"
 * into "run the repo's code".
 */
const PROJECT_FORBIDDEN = ["providers", "mcpServers", "plugins", "permissions", "trace", "web"] as const;

export const userConfigDir = () => path.join(os.homedir(), ".bee");

export function loadConfig(opts: {
  workspace: string;
  configPath?: string;
  trustProject?: boolean;
}): LoadedConfig {
  const warnings: string[] = [];
  const sources: string[] = ["<built-in defaults>"];
  let merged: unknown = structuredClone(DEFAULT_CONFIG);

  const userFile = opts.configPath ?? path.join(userConfigDir(), "config.json");
  if (existsSync(userFile)) {
    merged = deepMerge(merged, readJson(userFile));
    sources.push(userFile);
  }

  const projectFile = path.join(opts.workspace, ".bee", "config.json");
  let projectModel: string | undefined;
  if (existsSync(projectFile)) {
    const project = readJson(projectFile) as Record<string, unknown>;
    if (typeof project.model === "string") projectModel = project.model;
    if (!opts.trustProject) {
      for (const key of PROJECT_FORBIDDEN) {
        if (key in project) {
          warnings.push(`ignored "${key}" in ${projectFile} (use --trust-project to allow)`);
          delete project[key];
        }
      }
    }
    merged = deepMerge(merged, project);
    sources.push(projectFile);
  }

  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`invalid configuration:\n${issues}`);
  }
  const config = parsed.data;
  config.trace.dir = expandHome(config.trace.dir);
  return { config, sources, warnings, userFile, ...(projectModel ? { projectModel } : {}) };
}

/**
 * Remember the chosen model in the user config file (`undefined` removes it, back to the automatic
 * choice). Only the `model` key changes; the rest of the file is kept as it is. Creates the file if needed.
 */
export function saveUserModel(file: string, model: string | undefined): void {
  const current = existsSync(file) ? readJson(file) : {};
  if (!isPlainObject(current)) throw new Error(`${file} does not contain a JSON object`);
  const { model: _old, ...rest } = current;
  const next = model === undefined ? rest : { model, ...rest }; // "model" first: easy to spot
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
}

/** Replace ${VAR} with environment values; returns undefined if any referenced variable is unset. */
export function interpolateEnv(
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (value === undefined) return undefined;
  let missing = false;
  const out = value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_m, name: string) => {
    const v = env[name];
    if (v === undefined || v === "") missing = true;
    return v ?? "";
  });
  return missing ? undefined : out;
}

export const expandHome = (p: string) =>
  p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`cannot read ${file}: ${(err as Error).message}`, { cause: err });
  }
}

/** Objects merge recursively; arrays and primitives from `override` replace `base`. */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) out[k] = deepMerge(base[k], v);
  return out;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
