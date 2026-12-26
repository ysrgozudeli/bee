import { Agent } from "./agent/agent.js";
import { loadConfig, interpolateEnv, type LoadedConfig } from "./config/load.js";
import type { BeeConfig } from "./config/schema.js";
import { AnthropicProvider } from "./llm/anthropic.js";
import { OpenAiCompatibleProvider } from "./llm/openai-compatible.js";
import { RetryingProvider } from "./llm/retry.js";
import type { LlmProvider } from "./llm/types.js";
import { McpManager } from "./mcp/mcp-tools.js";
import { PermissionPolicy, type PermissionMode, type Prompter } from "./permissions/policy.js";
import { loadPlugins, type BeePlugin } from "./plugins.js";
import { HeuristicClassifier, type TaskClassifier } from "./routing/classifier.js";
import { LlmClassifier } from "./routing/llm-classifier.js";
import { AUTO } from "./agent/model-selector.js";
import { DEFAULT_POLICY, ModelRouter } from "./routing/router.js";
import { RoutingSelector } from "./routing/routing-selector.js";
import type { ModelProfile, TaskProfile } from "./routing/types.js";
import { JsonlTracer, newSessionId } from "./telemetry/trace.js";
import { builtinTools } from "./tools/builtin/index.js";
import { ToolRegistry } from "./tools/registry.js";
import { defaultShell } from "./tools/shell.js";
import { Workspace } from "./tools/workspace.js";
import { ToolOutputStore } from "./tool-output-store.js";

export interface SessionOptions {
  workspace: string;
  configPath?: string;
  trustProject?: boolean;
  prompter?: Prompter;
  permissionMode?: PermissionMode;
  /** Routing preferences (CLI flags); only used when the model is "auto". */
  routingDefaults?: Partial<Pick<TaskProfile, "latency" | "privacy" | "budget">>;
  /** Skip MCP servers and plugins (used by lightweight commands like `bee route`). */
  minimal?: boolean;
  /** The saved conversation's id, which names its trace file (default: a fresh id). */
  sessionId?: string;
  /** Where output too long for the model is saved for it to read (default: not saved, only cut). */
  toolOutputDir?: string;
}

export interface Session {
  agent: Agent;
  config: BeeConfig;
  loaded: LoadedConfig;
  models: ModelProfile[];
  providers: Map<string, LlmProvider>;
  /** Providers whose base URL references an unset environment variable. */
  unconfiguredProviders: string[];
  tools: ToolRegistry;
  /** Decides which tool calls may run; its mode can change mid-session (`/mode`, Shift+Tab). */
  permissions: PermissionPolicy;
  /** The multi-criteria router behind `--model auto`. */
  routing: RoutingSelector;
  tracer?: JsonlTracer;
  warnings: string[];
  close(): Promise<void>;
}

/** Composition root: the only place that knows how all the pieces are wired together. */
export async function createSession(opts: SessionOptions): Promise<Session> {
  const loaded = loadConfig({
    workspace: opts.workspace,
    ...(opts.configPath ? { configPath: opts.configPath } : {}),
    ...(opts.trustProject ? { trustProject: true } : {}),
  });
  const { config } = loaded;
  const warnings = [...loaded.warnings];
  const outputStore = opts.toolOutputDir ? new ToolOutputStore(opts.toolOutputDir) : undefined;
  // Read tools may open saved outputs, which live outside the workspace.
  const workspace = new Workspace(opts.workspace, { readRoots: outputStore ? [outputStore.dir] : [] });

  // ---- providers ----
  const late: { agent?: Agent } = {}; // the agent is created after its providers
  const providers = new Map<string, LlmProvider>();
  const unconfiguredProviders: string[] = [];
  for (const [id, p] of Object.entries(config.providers)) {
    const baseUrl = interpolateEnv(p.baseUrl);
    if (p.baseUrl !== undefined && baseUrl === undefined) {
      unconfiguredProviders.push(id);
      continue;
    }
    const apiKey = (p.apiKeyEnv ? process.env[p.apiKeyEnv] : undefined) ?? p.apiKey;
    const raw: LlmProvider =
      p.type === "anthropic"
        ? new AnthropicProvider({
            id,
            timeoutMs: p.timeoutMs,
            ...(apiKey ? { apiKey } : {}),
            ...(baseUrl ? { baseUrl } : {}),
          })
        : new OpenAiCompatibleProvider({
            id,
            baseUrl: (baseUrl ?? "").replace(/\/+$/, ""),
            timeoutMs: p.timeoutMs,
            sendReasoningEffort: p.sendReasoningEffort,
            ...(apiKey ? { apiKey } : {}),
            ...(p.headers ? { extraHeaders: p.headers } : {}),
          });
    providers.set(
      id,
      new RetryingProvider(raw, config.retry, (attempt, error, delayMs) =>
        late.agent?.emit({ type: "retry", provider: id, attempt, delayMs, error: error.message }),
      ),
    );
  }

  // ---- models & (optional) routing ----
  const models: ModelProfile[] = Object.entries(config.models).map(([name, m]) => ({ name, ...m }));
  for (const m of models) {
    if (m.enabled && !(m.provider in config.providers))
      warnings.push(`model "${m.name}" uses unknown provider "${m.provider}"`);
  }
  if (config.model && config.model !== AUTO && !models.some((m) => m.name === config.model))
    warnings.push(
      `"model" is set to unknown model "${config.model}"; known: ${[...models.map((m) => m.name), AUTO].join(", ")}`,
    );
  const router = new ModelRouter(models, { ...DEFAULT_POLICY, ...config.routing.policy });

  let classifier: TaskClassifier = new HeuristicClassifier();
  if (config.routing.classifier === "llm") {
    const cm = models.find((m) => m.name === config.routing.classifierModel);
    const cp = cm && providers.get(cm.provider);
    if (cm && cp) classifier = new LlmClassifier(cp, cm);
    else
      warnings.push(
        `classifier model "${config.routing.classifierModel}" unavailable; using heuristic classifier`,
      );
  }

  const routing = new RoutingSelector(classifier, router, {
    ...config.routing.defaults,
    ...opts.routingDefaults,
  });

  // ---- tools, plugins, MCP ----
  const tools = new ToolRegistry();
  for (const t of builtinTools(config.web)) tools.register(t);

  let plugins: BeePlugin[] = [];
  const mcp = new McpManager();
  if (!opts.minimal) {
    plugins = await loadPlugins(config.plugins, opts.workspace);
    for (const p of plugins) for (const t of (await p.tools?.()) ?? []) tools.register(t);
    const mcpTools = await mcp.connect(config.mcpServers, (server, err) =>
      warnings.push(`MCP server "${server}" failed to start: ${err.message}`),
    );
    for (const t of mcpTools) tools.register(t);
  }

  const permissions = new PermissionPolicy(
    { ...config.permissions, mode: opts.permissionMode ?? config.permissions.mode },
    opts.prompter,
  );

  const shell = config.agent.shell ?? defaultShell();
  if (shell === true && process.platform === "win32" && !opts.minimal)
    warnings.push(
      'run_command uses cmd.exe, where the bash commands models write often fail. Install Git for Windows (bee then uses its bash) or set "agent.shell" in ~/.bee/config.json.',
    );

  const agent = new Agent({
    settings: {
      maxIterations: config.agent.maxIterations,
      maxCostUsd: config.agent.maxCostUsd,
      toolOutputMaxChars: config.agent.toolOutputMaxChars,
      commandTimeoutMs: config.agent.commandTimeoutSeconds * 1000,
      shell,
      compactAt: config.agent.compactAt,
      compactTo: config.agent.compactTo,
      keepRecentTokens: config.agent.keepRecentTokens,
      ...(config.model ? { model: config.model } : {}),
    },
    workspace,
    providers,
    models,
    selector: routing,
    tools,
    permissions,
    plugins,
    ...(outputStore ? { saveToolOutput: (output, call) => outputStore.save(output, call) } : {}),
  });
  late.agent = agent;

  let tracer: JsonlTracer | undefined;
  if (config.trace.enabled && !opts.minimal) {
    tracer = new JsonlTracer(config.trace.dir, opts.sessionId ?? newSessionId());
    agent.on(tracer.listener);
  }

  // With a configured model the health check runs in the background (the prompt shows at once). Without
  // one, the default is "the first model whose provider is up", which the banner needs now.
  if (config.model) agent.probeInBackground();
  else await agent.refreshAvailability();
  if (!config.model)
    warnings.push(
      `no "model" in config; using "${agent.selectedModel()}". Set "model" in ~/.bee/config.json (or "auto" for routing).`,
    );

  return {
    agent,
    config,
    loaded,
    models,
    providers,
    unconfiguredProviders,
    tools,
    permissions,
    routing,
    ...(tracer ? { tracer } : {}),
    warnings,
    async close() {
      await mcp.close();
      await tracer?.close();
    },
  };
}
