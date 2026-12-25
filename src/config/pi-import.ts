import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Locality } from "../routing/types.js";

/** Shape of pi's ~/.pi/agent/models.json (only the fields we use). */
interface PiModels {
  providers?: Record<
    string,
    {
      name?: string;
      baseUrl?: string;
      api?: string;
      apiKey?: string;
      models?: Array<{
        id: string;
        name?: string;
        contextWindow?: number;
        maxTokens?: number;
        reasoning?: boolean;
      }>;
    }
  >;
}

export const PI_MODELS_FILE = path.join(os.homedir(), ".pi", "agent", "models.json");

export interface ImportResult {
  config: { providers: Record<string, unknown>; models: Record<string, unknown> };
  notes: string[];
}

/**
 * Converts pi's custom providers into bee config. Only OpenAI-compatible providers are imported.
 * Locality is inferred from the host (localhost → local, private ranges → lan, anything else → cloud), and
 * llama.cpp servers are asked for their real context size, which may differ from what pi was told.
 */
export async function importFromPi(file = PI_MODELS_FILE): Promise<ImportResult> {
  if (!existsSync(file)) throw new Error(`pi config not found at ${file}`);
  const pi = JSON.parse(readFileSync(file, "utf8")) as PiModels;
  const providers: Record<string, unknown> = {};
  const models: Record<string, unknown> = {};
  const notes: string[] = [];

  for (const [id, p] of Object.entries(pi.providers ?? {})) {
    if (!p.baseUrl || (p.api && !p.api.startsWith("openai"))) {
      notes.push(`skipped pi provider "${id}" (api ${p.api ?? "unknown"} is not OpenAI-compatible)`);
      continue;
    }
    const baseUrl = p.baseUrl.replace(/\/+$/, "");
    const locality = inferLocality(baseUrl);
    providers[id] = { type: "openai-compatible", baseUrl, ...(p.apiKey ? { apiKey: p.apiKey } : {}) };

    for (const m of p.models ?? []) {
      let contextWindow = m.contextWindow ?? 32_768;
      const served = await probeLlamaCppContext(baseUrl, p.apiKey);
      if (served && served !== contextWindow) {
        notes.push(
          `${id}/${m.id}: server reports n_ctx=${served} (pi says ${contextWindow}); using ${served}`,
        );
        contextWindow = served;
      }
      const alias = `${id}-${m.id}`.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
      models[alias] = {
        provider: id,
        model: m.id,
        locality,
        contextWindow,
        maxOutputTokens: Math.min(m.maxTokens ?? 4096, 16_384),
        speed: "normal",
        // Unknown model quality: neutral skills. Calibrate these for your model (see README "Calibrating").
        skills: { general: 3, coding: 3, reasoning: 3, architecture: 3 },
        toolCalling: "native",
        temperature: 0.6,
      };
      notes.push(`imported ${alias} (${locality}, ${contextWindow} ctx) — review its skills in the config`);
    }
  }
  return { config: { providers, models }, notes };
}

export function inferLocality(baseUrl: string): Locality {
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return "cloud";
  }
  if (host === "localhost" || host === "::1" || host.startsWith("127.")) return "local";
  if (
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.endsWith(".local") ||
    host.endsWith(".lan")
  ) {
    return "lan";
  }
  return "cloud";
}

/** llama.cpp's server exposes GET /props with the context size it was started with. */
async function probeLlamaCppContext(baseUrl: string, apiKey?: string): Promise<number | undefined> {
  try {
    const root = baseUrl.replace(/\/v1$/, "");
    const res = await fetch(`${root}/props`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return undefined;
    const props = (await res.json()) as { default_generation_settings?: { n_ctx?: number } };
    return props.default_generation_settings?.n_ctx;
  } catch {
    return undefined;
  }
}
