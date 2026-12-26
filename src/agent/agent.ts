import { LlmError } from "../llm/errors.js";
import { extractTextToolCalls, toTextToolProtocol } from "../llm/text-tool-calls.js";
import { estimateConversationTokens, estimateTextTokens, updateRatio } from "../llm/tokens.js";
import {
  addUsage,
  emptyUsage,
  subtractUsage,
  totalInputTokens,
  type ChatRequest,
  type ChatResponse,
  type Effort,
  type LlmProvider,
  type Message,
  type ToolCall,
  type Usage,
} from "../llm/types.js";
import type { PermissionPolicy } from "../permissions/policy.js";
import type { BeePlugin } from "../plugins.js";
import { NoEligibleModelError, type ModelProfile } from "../routing/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import { ToolError, type ToolResult } from "../tools/types.js";
import type { Workspace } from "../tools/workspace.js";
import { CacheWatch } from "./cache-watch.js";
import { SummaryCompaction, type CompactionResult, type CompactionStrategy } from "./context.js";
import type { AgentEvent, AgentListener, StopReason } from "./events.js";
import { AUTO, type ModelSelection, type ModelSelector, type SelectionHints } from "./model-selector.js";
import { buildSystemPrompt } from "./system-prompt.js";
import { closeOpenToolCalls, fitToolOutput, notRunResult, type SaveToolOutput } from "./tool-results.js";
import { FileTracker } from "../tools/file-tracker.js";

export interface AgentSettings {
  maxIterations: number;
  maxCostUsd: number;
  toolOutputMaxChars: number;
  commandTimeoutMs: number;
  shell: string | true;
  compactAt: number;
  /** Compact down to this fraction of the window (default 0.45), so compactions are rare. */
  compactTo?: number;
  /** Most tokens of recent messages a summarising compaction keeps verbatim (at most 25% of the window). */
  keepRecentTokens?: number;
  /**
   * The session's model: an alias, or "auto" to let `selector` pick per turn. When unset, the first enabled
   * model whose provider is reachable.
   */
  model?: string;
}

export interface AgentDeps {
  settings: AgentSettings;
  workspace: Workspace;
  providers: ReadonlyMap<string, LlmProvider>;
  models: readonly ModelProfile[];
  /** Picks the model when the selection is "auto" (the multi-criteria router). Optional. */
  selector?: ModelSelector;
  tools: ToolRegistry;
  permissions: PermissionPolicy;
  plugins?: readonly BeePlugin[];
  compaction?: CompactionStrategy;
  /** Saves output too long for the model to a file it can read later (see `fitToolOutput`). Optional. */
  saveToolOutput?: SaveToolOutput;
}

export interface RunOptions {
  /** Routing hints for this turn (CLI flags); only used when the selection is "auto". */
  hints?: SelectionHints;
  /** Use this model alias (or "auto") for this turn instead of the session's model. */
  model?: string;
  signal?: AbortSignal;
  /**
   * Called whenever the conversation grew during the turn (the prompt, a tool request, each tool result) so
   * the caller can save it: a crash mid-turn then loses at most the step that was running.
   */
  onCheckpoint?: () => void;
}

/** What `/context` shows: the estimated parts of the next request against the model's window. */
export interface ContextBreakdown {
  /** The model the next turn would use ("auto" resolves to the model that answered last). */
  model: string;
  contextWindow: number;
  systemTokens: number;
  toolTokens: number;
  historyTokens: number;
  totalTokens: number;
  /** Request size where compaction kicks in (window × compactAt − maxOutputTokens). */
  compactTarget: number;
  /** True once the estimates are corrected by this model's real token counts. */
  calibrated: boolean;
  compactAt: number;
  maxOutputTokens: number;
  toolCount: number;
  messageCount: number;
}

export interface TurnResult {
  text: string;
  stopReason: StopReason;
  usage: Usage;
  costUsd: number;
  iterations: number;
  modelsUsed: string[];
  selection?: ModelSelection;
}

/** Share of a model's usable window one tool result may take (the configured maximum applies too). */
const TOOL_OUTPUT_WINDOW_SHARE = 0.15;

/** Identical tool calls allowed per turn before the loop guard intervenes. */
const MAX_IDENTICAL_CALLS = 2;

/**
 * The agent loop (a.k.a. ReAct / tool-use loop):
 *
 *   user prompt → model → [ run requested tools → feed results back → model ]* → answer
 *
 * The model is the session's fixed model, unless the user selected "auto": then a `ModelSelector` (the
 * multi-criteria router) picks one at the start of the turn.
 *
 * One `Agent` holds one conversation. Each `run()` is one user turn, which may take many model calls.
 */
export class Agent {
  private history: Message[] = [];
  private readonly listeners: AgentListener[] = [];
  /** provider id → why it is unusable right now */
  private readonly unavailableProviders = new Map<string, string>();
  private readonly compaction: CompactionStrategy;
  private sessionCostUsd = 0;
  private lastProbe = 0;
  /** The startup health check while it runs in the background (see `probeInBackground`). */
  private probing: Promise<unknown> | undefined;
  private sessionUsage: Usage = emptyUsage();
  /** Files the model has read this conversation: edit_file and write_file need a fresh read. */
  private readonly files = new FileTracker();
  /** The previous turn's selection and the model that answered it (sticky routing, prompt header). */
  private previous: { model: string; selection: ModelSelection } | undefined;
  /** System prompt per model alias, built once and reused so provider prompt caches stay valid. */
  private readonly systemPrompts = new Map<string, string>();
  /** Per model alias: real input tokens / estimated, learned from responses (see `updateRatio`). */
  private readonly tokenRatios = new Map<string, number>();
  /** Notices when a response read far fewer cached tokens than the one before (see `cache_break`). */
  private readonly cacheWatch = new CacheWatch();
  /** Estimated size of the model-independent system prompt, for routing before a model is picked. */
  private genericSystemTokens: number | undefined;

  constructor(private readonly deps: AgentDeps) {
    this.compaction = deps.compaction ?? new SummaryCompaction();
  }

  on(listener: AgentListener): () => void {
    this.listeners.push(listener);
    return () => this.listeners.splice(this.listeners.indexOf(listener) >>> 0, 1);
  }

  get messages(): readonly Message[] {
    return this.history;
  }

  get totals(): { usage: Usage; costUsd: number } {
    return { usage: this.sessionUsage, costUsd: this.sessionCostUsd };
  }

  /** Estimated tokens held in the conversation history (what a reset frees). */
  get contextTokens(): number {
    return estimateConversationTokens(this.history);
  }

  /**
   * What the next request would send, broken down by part (the `/context` view): the system prompt, the
   * tool definitions and the conversation, against the selected model's window. All estimates.
   */
  contextBreakdown(override?: string): ContextBreakdown {
    const model = this.modelFor(override);
    const tools = this.deps.tools.specs();
    const parts = model
      ? this.requestParts(model)
      : {
          system: this.genericSystem(),
          tools: estimateConversationTokens([], tools),
          history: estimateConversationTokens(this.history),
        };
    const ratio = (model && this.tokenRatios.get(model.name)) ?? 1;
    const systemTokens = Math.ceil(parts.system * ratio);
    const toolTokens = Math.ceil(parts.tools * ratio);
    const historyTokens = Math.ceil(parts.history * ratio);
    const contextWindow = model?.contextWindow ?? 0;
    const compactTarget = model ? this.limits(model).trigger : 0;
    return {
      model: model?.name ?? "(none)",
      contextWindow,
      systemTokens,
      toolTokens,
      historyTokens,
      totalTokens: systemTokens + toolTokens + historyTokens,
      compactTarget,
      calibrated: model !== undefined && this.tokenRatios.has(model.name),
      compactAt: this.deps.settings.compactAt,
      maxOutputTokens: model?.maxOutputTokens ?? 0,
      toolCount: tools.length,
      messageCount: this.history.length,
    };
  }

  /** Forget the conversation. Session totals, routing defaults and permission grants are kept. */
  reset(): void {
    this.history = [];
    this.previous = undefined;
    this.files.clear();
    this.systemPrompts.clear();
    this.genericSystemTokens = undefined;
    this.cacheWatch.reset();
  }

  /** Replace the conversation with a saved one (resuming a session). Session totals are kept. */
  restore(messages: readonly Message[]): void {
    this.history = [...closeOpenToolCalls(messages.filter((m) => m.role !== "system"))];
    this.previous = undefined;
    this.files.clear(); // the files may have changed since: the model reads them again
    this.systemPrompts.clear();
    this.genericSystemTokens = undefined;
    this.cacheWatch.reset();
  }

  /** What is selected for a turn: the override, else the session's model, else the default model. */
  selectedModel(override?: string): string {
    return override ?? this.deps.settings.model ?? this.defaultModel()?.name ?? "(none)";
  }

  /** Change the session's model (an alias or "auto"); undefined goes back to the automatic choice. */
  setModel(model: string | undefined): void {
    if (model === undefined) delete this.deps.settings.model;
    else this.deps.settings.model = model;
  }

  /** The model that answered the last turn, if any. */
  get lastModel(): string | undefined {
    return this.previous?.model;
  }

  get workspaceRoot(): string {
    return this.deps.workspace.root;
  }

  /**
   * Health-check providers in parallel (short timeout) so routing skips servers that are down instead of
   * waiting for a long request timeout. With `onlyUnavailable`, re-checks just the ones marked down.
   */
  async refreshAvailability(onlyUnavailable = false): Promise<Map<string, boolean>> {
    this.lastProbe = Date.now();
    const ids = onlyUnavailable
      ? [...this.unavailableProviders.keys()]
      : [...new Set(this.deps.models.filter((m) => m.enabled).map((m) => m.provider))];
    const results = await Promise.all(
      ids.map(async (id) => {
        const provider = this.deps.providers.get(id);
        if (!provider)
          return [id, false, "is not configured (check its baseUrl / environment variable)"] as const;
        return [id, await provider.isAvailable(), "is unreachable"] as const;
      }),
    );
    for (const [id, up, reason] of results) {
      if (up) this.unavailableProviders.delete(id);
      else this.unavailableProviders.set(id, reason);
    }
    return new Map(results.map(([id, up]) => [id, up]));
  }

  /**
   * Start the health check without waiting for it, so the prompt appears at once; `plan()` and `run()`
   * wait for it (usually long done by the time the user has typed a prompt).
   */
  probeInBackground(): void {
    const probe: Promise<unknown> = this.refreshAvailability()
      .catch(() => undefined)
      .finally(() => {
        if (this.probing === probe) this.probing = undefined;
      });
    this.probing = probe;
  }

  /** Pick the model for a prompt without running anything. Used by `bee route` and the REPL's /route. */
  async plan(prompt: string, opts: RunOptions = {}): Promise<ModelSelection> {
    await this.probing;
    const selected = this.selectedModel(opts.model);
    if (selected !== AUTO) return this.fixedSelection(selected);
    if (!this.deps.selector) throw new Error('"auto" needs a model selector, and none is configured');
    const picked = await this.deps.selector.select({
      prompt,
      conversationTokens:
        estimateConversationTokens(this.history, this.deps.tools.specs()) + this.genericSystem(),
      unavailableProviders: this.unavailableProviders,
      ...(this.previous ? { previous: this.previous } : {}),
      ...(opts.hints ? { hints: opts.hints } : {}),
    });
    return { selected, ...picked };
  }

  async run(prompt: string, opts: RunOptions = {}): Promise<TurnResult> {
    const signal = opts.signal ?? new AbortController().signal;
    const turnUsageStart = this.sessionUsage;
    const turnCostStart = this.sessionCostUsd;
    const modelsUsed: string[] = [];
    /** Last model that returned a response this turn; the next turn's router prefers it. */
    let answeredBy: string | undefined;
    await this.probing; // the default model and the router depend on which providers are up
    const auto = this.selectedModel(opts.model) === AUTO;
    this.emit({ type: "turn_start", prompt, ...(auto ? {} : { model: this.selectedModel(opts.model) }) });
    // Re-probe providers that were down, at most once a minute (a restarted Ollama comes back on its own).
    // Only the router uses availability; a fixed model has no fallbacks, so it must not wait on probes.
    if (auto && this.unavailableProviders.size > 0 && Date.now() - this.lastProbe > 60_000) {
      await this.refreshAvailability(true);
    }

    const finish = (
      text: string,
      stopReason: StopReason,
      iterations: number,
      selection?: ModelSelection,
    ): TurnResult => {
      const usage = subtractUsage(this.sessionUsage, turnUsageStart);
      const costUsd = this.sessionCostUsd - turnCostStart;
      if (selection && answeredBy) this.previous = { model: answeredBy, selection };
      this.emit({ type: "turn_end", text, stopReason, usage, costUsd, iterations });
      return {
        text,
        stopReason,
        usage,
        costUsd,
        iterations,
        modelsUsed,
        ...(selection ? { selection } : {}),
      };
    };

    // ---- 1. pick the model ----------------------------------------------------------------------------
    let selection: ModelSelection;
    try {
      selection = await this.plan(prompt, opts);
    } catch (err) {
      const message =
        err instanceof NoEligibleModelError
          ? err.message
          : `model selection failed: ${(err as Error).message}`;
      this.emit({ type: "error", message });
      return finish(message, "error", 0);
    }
    // A turn that ended abnormally (an exception mid-tool, say) can leave calls without results.
    const closed = closeOpenToolCalls(this.history);
    if (closed !== this.history) this.history = [...closed];
    this.history.push({ role: "user", content: prompt });
    const checkpoint = () => safely(() => opts.onCheckpoint?.());
    checkpoint();
    this.emit({ type: "route", selection });
    for (const w of selection.decision?.warnings ?? []) this.emit({ type: "warning", message: w });

    const candidates = [selection.model, ...selection.fallbacks];
    let current = 0;
    const callCounts = new Map<string, number>();
    const effort = selection.effort;

    // ---- 2. the loop -------------------------------------------------------------------------------------
    for (let iteration = 1; iteration <= this.deps.settings.maxIterations; iteration++) {
      if (signal.aborted) return finish("Interrupted.", "aborted", iteration - 1, selection);

      const model = candidates[current];
      if (!model)
        return finish("All candidate models failed for this turn.", "error", iteration - 1, selection);
      if (!modelsUsed.includes(model.name)) modelsUsed.push(model.name);

      // 2a. keep the conversation inside this model's context window
      const fits = await this.fitContext(model, signal);
      if (signal.aborted) return finish("Interrupted.", "aborted", iteration - 1, selection);
      if (!fits) {
        const next = candidates.findIndex((m, i) => i > current && this.fits(m));
        if (next === -1)
          return finish(
            candidates.length > 1
              ? "The conversation no longer fits any eligible model's context window. Use /reset to start fresh."
              : `The conversation no longer fits ${model.name}'s context window. Use /reset to start fresh.`,
            "error",
            iteration - 1,
            selection,
          );
        this.emit({
          type: "reroute",
          from: model.name,
          to: candidates[next]!.name,
          reason: "context window too small",
        });
        current = next;
        iteration--;
        continue;
      }

      // 2b. call the model (falling back down the ranked candidate list on failure)
      let response: ChatResponse;
      try {
        response = await this.callModel(model, effort, iteration, signal);
      } catch (err) {
        if (signal.aborted) return finish("Interrupted.", "aborted", iteration - 1, selection);
        const reason = err instanceof Error ? err.message : String(err);
        if (err instanceof LlmError && !err.fallbackable) {
          this.emit({ type: "error", message: reason });
          return finish(reason, "error", iteration - 1, selection);
        }
        if (err instanceof LlmError && err.retryable)
          this.unavailableProviders.set(model.provider, "failed during this session");
        const next = candidates[current + 1];
        if (!next) {
          this.emit({ type: "error", message: reason });
          return finish(`Model call failed: ${reason}`, "error", iteration - 1, selection);
        }
        this.emit({ type: "reroute", from: model.name, to: next.name, reason });
        current++;
        iteration--;
        continue;
      }

      answeredBy = model.name;
      const assistant = response.message;
      if (assistant.toolCalls.length === 0 && model.toolCalling === "text") {
        assistant.toolCalls = extractTextToolCalls(assistant.content, this.deps.tools.names());
      }
      this.history.push(assistant);
      checkpoint();
      if (response.reasoning) this.emit({ type: "reasoning", text: response.reasoning });
      const isFinal = assistant.toolCalls.length === 0;
      if (assistant.content.trim() && !(model.toolCalling === "text" && !isFinal)) {
        this.emit({ type: "assistant_text", text: assistant.content, final: isFinal });
      }

      if (response.finishReason === "refusal") {
        const next = candidates[current + 1];
        if (next) {
          this.history.pop();
          this.emit({
            type: "reroute",
            from: model.name,
            to: next.name,
            reason: "model declined the request",
          });
          current++;
          continue;
        }
      }

      if (this.sessionCostUsd > this.deps.settings.maxCostUsd) {
        return finish(
          `Stopped: session cost $${this.sessionCostUsd.toFixed(4)} exceeded the limit of $${this.deps.settings.maxCostUsd}.`,
          "budget",
          iteration,
          selection,
        );
      }

      if (isFinal) {
        if (response.finishReason === "length")
          this.emit({ type: "warning", message: "answer was cut off by the output token limit" });
        return finish(assistant.content, "done", iteration, selection);
      }

      // 2c. run the requested tools and append their results
      for (const call of assistant.toolCalls) {
        if (signal.aborted) {
          // Every call needs a result, or the provider rejects the next request.
          this.history.push(notRunResult(call));
          continue;
        }
        // Loop guard: small models sometimes repeat the exact same call forever.
        const signature = `${call.name}:${JSON.stringify(call.arguments)}`;
        const repeats = (callCounts.get(signature) ?? 0) + 1;
        callCounts.set(signature, repeats);
        if (repeats > MAX_IDENTICAL_CALLS + 2) {
          this.emit({
            type: "warning",
            message: `stopping: ${call.name} was called ${repeats} times with identical arguments`,
          });
          return finish(
            "Stopped: the model kept repeating the same tool call. Try rephrasing, or use a stronger model (--model).",
            "loop",
            iteration,
            selection,
          );
        }
        const result =
          repeats > MAX_IDENTICAL_CALLS
            ? {
                output: `You already called ${call.name} with these exact arguments ${repeats - 1} times and the result is in the conversation above. Do not call it again; use that result, try something different, or give your final answer.`,
                isError: true,
              }
            : await this.runTool(call, signal, this.toolOutputCap(model));
        this.history.push({
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          content: fitToolOutput(result.output, this.toolOutputCap(model), call, this.deps.saveToolOutput),
          isError: result.isError === true,
        });
        checkpoint();
      }
    }

    return finish(
      `Stopped after ${this.deps.settings.maxIterations} iterations without finishing. Ask me to continue if needed.`,
      "max_iterations",
      this.deps.settings.maxIterations,
      selection,
    );
  }

  // ---- internals -----------------------------------------------------------------------------------------

  private async callModel(
    model: ModelProfile,
    effort: Effort | undefined,
    iteration: number,
    signal: AbortSignal,
    history: readonly Message[] = this.history,
    purpose?: "compaction",
  ): Promise<ChatResponse> {
    const provider = this.deps.providers.get(model.provider);
    if (!provider)
      throw new LlmError(`provider "${model.provider}" is not configured`, { provider: model.provider });

    const tools = this.deps.tools.specs();
    const textMode = model.toolCalling === "text";
    const messages: Message[] = [
      { role: "system", content: this.systemPrompt(model) },
      // Text-mode models get tools described in the system prompt and results as plain messages.
      ...(textMode ? toTextToolProtocol([...history]) : history),
    ];
    const request: Omit<ChatRequest, "signal"> = {
      model: model.model,
      messages,
      tools: textMode ? [] : tools,
      maxOutputTokens: model.maxOutputTokens,
      ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
      ...(model.supportsEffort && effort ? { effort } : {}),
    };
    const estimate = estimateConversationTokens(messages, request.tools);
    this.emit({
      type: "model_request",
      model: model.name,
      iteration,
      estimatedTokens: Math.ceil(estimate * (this.tokenRatios.get(model.name) ?? 1)),
      request,
      ...(purpose ? { purpose } : {}),
    });

    const started = Date.now();
    const response = await provider.chat({ ...request, signal });

    const ratio = updateRatio(this.tokenRatios.get(model.name), estimate, totalInputTokens(response.usage));
    if (ratio !== undefined) this.tokenRatios.set(model.name, ratio);
    const costUsd = usageCost(response.usage, model);
    this.sessionUsage = addUsage(this.sessionUsage, response.usage);
    this.sessionCostUsd += costUsd;
    this.emit({
      type: "model_response",
      model: model.name,
      usage: response.usage,
      costUsd,
      durationMs: Date.now() - started,
      finishReason: response.finishReason,
      response,
    });
    // A summary request is not a step of the task; it neither sets nor checks the baseline.
    if (purpose !== "compaction") {
      const found = this.cacheWatch.observe(model.name, request, response.usage);
      if (found) this.emit({ type: "cache_break", model: model.name, ...found });
    }
    return response;
  }

  private async runTool(call: ToolCall, signal: AbortSignal, maxOutputChars: number): Promise<ToolResult> {
    const tool = this.deps.tools.get(call.name);
    if (!tool) {
      const result = {
        output: `Unknown tool "${call.name}". Available: ${[...this.deps.tools.names()].join(", ")}`,
        isError: true,
      };
      this.emit({ type: "tool_end", call, result, durationMs: 0 });
      return result;
    }

    let args: unknown;
    try {
      if ("__raw" in call.arguments)
        throw new Error(`arguments were not valid JSON: ${String(call.arguments.__raw).slice(0, 200)}`);
      args = tool.parse(call.arguments);
    } catch (err) {
      const result = { output: `Invalid arguments for ${call.name}: ${formatError(err)}`, isError: true };
      this.emit({ type: "tool_end", call, result, durationMs: 0 });
      return result;
    }

    for (const plugin of this.deps.plugins ?? []) {
      const veto = await plugin.beforeToolCall?.(call);
      if (veto) {
        this.emit({ type: "tool_denied", call, reason: `${plugin.name}: ${veto}` });
        return { output: `Blocked by policy (${plugin.name}): ${veto}`, isError: true };
      }
    }

    const decision = await this.deps.permissions.check(tool, args, signal);
    if (!decision.allowed) {
      this.emit({ type: "tool_denied", call, reason: decision.reason });
      return {
        output: `Permission denied (${decision.reason}). Do not retry this call; choose another approach or ask the user.`,
        isError: true,
      };
    }

    this.emit({ type: "tool_start", call, summary: tool.summarize(args) });
    const started = Date.now();
    let result: ToolResult;
    try {
      result = await tool.execute(args, {
        workspace: this.deps.workspace,
        signal,
        commandTimeoutMs: this.deps.settings.commandTimeoutMs,
        shell: this.deps.settings.shell,
        files: this.files,
        maxOutputChars,
      });
    } catch (err) {
      result = {
        output: err instanceof ToolError ? err.message : `Tool failed: ${formatError(err)}`,
        isError: true,
      };
    }
    this.emit({ type: "tool_end", call, result, durationMs: Date.now() - started });
    return result;
  }

  /**
   * The system prompt for a model, built on first use and then reused for the session: re-reading AGENTS.md
   * or the date on every call would change the prompt mid-session and lose the provider's prompt cache.
   */
  private systemPrompt(model: ModelProfile): string {
    let prompt = this.systemPrompts.get(model.name);
    if (prompt === undefined) {
      prompt = buildSystemPrompt({
        workspace: this.deps.workspace.root,
        textToolMode: model.toolCalling === "text",
        tools: this.deps.tools.specs(),
        shell: this.deps.settings.shell,
        model: { name: model.name, provider: model.provider, model: model.model },
      });
      this.systemPrompts.set(model.name, prompt);
    }
    return prompt;
  }

  /**
   * Compacts the history if the next request would cross the model's trigger, down to the (much lower)
   * target, so the next compaction is many calls away: each one rewrites the history and misses the prompt
   * cache. Returns false if the request still does not fit the model. An interrupt while the summary is
   * being written leaves the history as it was.
   */
  private async fitContext(model: ModelProfile, signal: AbortSignal): Promise<boolean> {
    if (this.requestTokens(model) <= this.limits(model).trigger) return true;
    const result = await this.runCompaction(model, { signal });
    return result !== undefined && this.requestTokens(model) <= this.limits(model).hard;
  }

  /**
   * `/compact [focus]`: summarise the conversation now, whatever its size, with the session's model (for
   * "auto", the model that answered last). Returns undefined when there is nothing to compact or no model.
   */
  async compact(
    opts: { focus?: string; model?: string; signal?: AbortSignal } = {},
  ): Promise<CompactionResult | undefined> {
    const model = this.modelFor(opts.model) ?? this.defaultModel();
    if (!model || this.history.length < 2) return undefined;
    const before = this.history;
    const result = await this.runCompaction(model, {
      signal: opts.signal ?? new AbortController().signal,
      force: true,
      ...(opts.focus ? { focus: opts.focus } : {}),
    });
    return result && this.history !== before ? result : undefined;
  }

  /**
   * Runs the compaction strategy for this model and installs its result, with a `compaction` event that
   * carries real request sizes. Undefined if interrupted (the history is then unchanged).
   */
  private async runCompaction(
    model: ModelProfile,
    opts: { signal: AbortSignal; focus?: string; force?: boolean },
  ): Promise<CompactionResult | undefined> {
    const { target, hard, trigger } = this.limits(model);
    // Above the target but below this, a summarised history is kept rather than losing recent messages:
    // the trigger minus room for one more full tool result, so the next call does not compact again.
    const ceiling = Math.max(target, trigger - Math.ceil(this.toolOutputCap(model) / 3.5));
    const before = this.requestTokens(model);
    const ratio = this.tokenRatios.get(model.name) ?? 1;
    const system = this.requestParts(model).system;
    const textMode = model.toolCalling === "text";
    let result: CompactionResult;
    try {
      // The strategy measures history + tool definitions in raw estimates; the system prompt is fixed.
      result = await this.compaction.compact({
        messages: this.history,
        tools: textMode ? [] : this.deps.tools.specs(),
        targetTokens: Math.floor(target / ratio) - system,
        ceilingTokens: Math.floor(ceiling / ratio) - system,
        requestBudget: Math.floor(hard / ratio) - system,
        windowTokens: model.contextWindow - model.maxOutputTokens,
        ...(this.deps.settings.keepRecentTokens !== undefined
          ? { keepRecentTokens: this.deps.settings.keepRecentTokens }
          : {}),
        summarize: async (messages, instruction) => {
          const history: Message[] = [...messages, { role: "user", content: instruction }];
          const response = await this.callModel(model, undefined, 0, opts.signal, history, "compaction");
          return response.message.content;
        },
        signal: opts.signal,
        ...(opts.focus ? { focus: opts.focus } : {}),
        ...(opts.force ? { force: true } : {}),
      });
    } catch (err) {
      if (opts.signal.aborted) return undefined;
      throw err;
    }
    for (const message of result.warnings) this.emit({ type: "warning", message });
    if (result.messages === this.history) return result;
    this.history = [...result.messages];
    this.cacheWatch.reset(); // the rewritten history misses the cache on every model: expected, not a break
    this.emit({
      type: "compaction",
      model: model.name,
      beforeTokens: before,
      afterTokens: this.requestTokens(model),
      strategy: result.strategy,
      summarized: result.summarized,
    });
    return result;
  }

  private fits(model: ModelProfile): boolean {
    return this.requestTokens(model) <= this.limits(model).trigger;
  }

  /**
   * A model's thresholds, in request tokens: compact above `trigger`, down to `target`; `hard` is what the
   * window can take next to the reserved output.
   */
  private limits(model: ModelProfile): { trigger: number; target: number; hard: number } {
    const { compactAt } = this.deps.settings;
    const compactTo = Math.min(this.deps.settings.compactTo ?? 0.45, compactAt - 0.05);
    return {
      trigger: Math.floor(model.contextWindow * compactAt) - model.maxOutputTokens,
      target: Math.floor(model.contextWindow * compactTo) - model.maxOutputTokens,
      hard: model.contextWindow - model.maxOutputTokens,
    };
  }

  /** The next request's estimated size for this model, corrected by its learned token ratio. */
  private requestTokens(model: ModelProfile): number {
    const p = this.requestParts(model);
    return Math.ceil((p.system + p.tools + p.history) * (this.tokenRatios.get(model.name) ?? 1));
  }

  /** Raw estimates of what a request to this model sends: its real system prompt, tool definitions, history. */
  private requestParts(model: ModelProfile): { system: number; tools: number; history: number } {
    const textMode = model.toolCalling === "text";
    return {
      system: estimateTextTokens(this.systemPrompt(model)), // text mode: includes the tool descriptions
      tools: textMode ? 0 : estimateConversationTokens([], this.deps.tools.specs()),
      history: estimateConversationTokens(textMode ? toTextToolProtocol(this.history) : this.history),
    };
  }

  /** The model-independent system prompt's size (routing needs a size before it has picked a model). */
  private genericSystem(): number {
    this.genericSystemTokens ??= estimateTextTokens(
      buildSystemPrompt({
        workspace: this.deps.workspace.root,
        textToolMode: false,
        tools: this.deps.tools.specs(),
        shell: this.deps.settings.shell,
      }),
    );
    return this.genericSystemTokens;
  }

  /** The most characters one tool result may keep for this model: ~15% of its usable window. */
  private toolOutputCap(model: ModelProfile): number {
    const windowChars = (model.contextWindow - model.maxOutputTokens) * TOOL_OUTPUT_WINDOW_SHARE * 3.5;
    return Math.max(2000, Math.min(this.deps.settings.toolOutputMaxChars, Math.floor(windowChars)));
  }

  /** A model the user chose by alias: no routing, no fallbacks. */
  private fixedSelection(alias: string): ModelSelection {
    return { selected: alias, model: this.modelOrThrow(alias), fallbacks: [] };
  }

  /** The profile behind an alias, or undefined (used where a missing model must not throw). */
  private modelOrThrow(alias: string): ModelProfile {
    const model = this.deps.models.find((m) => m.name === alias);
    if (!model)
      throw new Error(
        `unknown model "${alias}". Known: ${[...this.deps.models.map((m) => m.name), AUTO].join(", ")}`,
      );
    if (model.toolCalling === "none") throw new Error(`model "${alias}" cannot call tools`);
    return model;
  }

  /**
   * The profile `/context` measures against: the override, the session's model, or — for "auto" — the model
   * that answered the last turn (the router keeps it while the task profile is unchanged).
   */
  private modelFor(override?: string): ModelProfile | undefined {
    const selected = this.selectedModel(override);
    if (selected !== AUTO) {
      try {
        return this.modelOrThrow(selected);
      } catch {
        return undefined;
      }
    }
    const last = this.previous?.model;
    return last ? this.deps.models.find((m) => m.name === last) : undefined;
  }

  /**
   * Used when no model is configured: among enabled models whose provider is up, prefer native tool
   * calling (text-mode models are much less reliable at tools), then the best coding skill. Config order
   * breaks ties.
   */
  private defaultModel(): ModelProfile | undefined {
    const rank = (m: ModelProfile) => (m.toolCalling === "native" ? 10 : 0) + m.skills.coding;
    const usable = this.deps.models
      .filter((m) => m.enabled && m.toolCalling !== "none")
      .sort((a, b) => rank(b) - rank(a)); // stable: equal ranks keep config order
    return usable.find((m) => !this.unavailableProviders.has(m.provider)) ?? usable[0];
  }

  /** Publish an event to listeners and plugins (also used by integrations, e.g. retry notifications). */
  emit(event: AgentEvent): void {
    for (const l of this.listeners) safely(() => l(event));
    for (const p of this.deps.plugins ?? []) if (p.onEvent) safely(() => p.onEvent!(event));
  }
}

/** What a response cost: uncached input, cache reads and writes (each at its own price) and output. */
export function usageCost(usage: Usage, model: ModelProfile): number {
  const input = model.inputCostPerMTok;
  return (
    (usage.inputTokens * input +
      (usage.cacheReadTokens ?? 0) * (model.cacheReadCostPerMTok ?? input) +
      (usage.cacheWriteTokens ?? 0) * (model.cacheWriteCostPerMTok ?? input) +
      usage.outputTokens * model.outputCostPerMTok) /
    1_000_000
  );
}

function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // A misbehaving listener must never break the agent loop.
  }
}

function formatError(err: unknown): string {
  if (
    err &&
    typeof err === "object" &&
    "issues" in err &&
    Array.isArray((err as { issues: unknown[] }).issues)
  ) {
    return (err as { issues: Array<{ path: unknown[]; message: string }> }).issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}
