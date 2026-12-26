# bee architecture

## The big picture

```
 user ──► CLI / any UI ──────────────────────────────────────────────┐ (listens to events)
            │                                                         │
            ▼                                                         │
        ┌────────┐  only with --model auto: ┌──────────────────────────┐ │
        │ Agent  │────────────────────────► │ ModelSelector            │ │
        │ (loop) │◄──────────────────────── │ (Classifier → Router)    │ │
        │        │   model (+ fallbacks)    └──────────────────────────┘ │
        │        │                                                    │
        │        │  chat(messages, tools)   ┌───────────────────────┐ │
        │        │────────────────────────► │ LlmProvider (+retry)  │ │
        │        │◄──────────────────────── │ Ollama/llama.cpp/...  │ │
        │        │   text + tool calls      │ Anthropic             │ │
        │        │                          └───────────────────────┘ │
        │        │  permission? ──► PermissionPolicy ──► Prompter     │
        │        │  execute     ──► ToolRegistry (builtin/plugin/MCP) │
        │        │                   └─ Workspace sandbox             │
        │        │── events ─────────────────────────────────────────►┘ (renderer, JSONL tracer, plugins)
        └────────┘
```

## The loop (src/agent/agent.ts)

```
run(prompt):
  model    = the session's model (config "model" / --model / /model)
  if model is "auto": model, fallbacks = selector.select(prompt, ...)   # the router, once per turn
  history += user(prompt)
  repeat up to maxIterations:
    fit history into the model's window (compact, or move to a model with a bigger window)
    response = provider.chat(system + history, tools)  # on failure → next fallback model
    history += response
    if no tool calls → return the answer
    for each tool call:
      validate args (zod) → plugin veto → permission → execute → history += result
```

`restore(messages)` replaces the history with a saved conversation, so a resumed session continues
where it left off (see [Per-folder history](#per-folder-history-srcsession-storets)).

Everything else in the project supports this loop. A few rules it follows:

- **Errors are data.** Invalid arguments, failed commands and denied permissions all go back to the model
  as tool results. The model reads them and adjusts. Only a failure of the infrastructure itself (no
  model reachable, budget exceeded) ends a turn.
- **The loop never prints.** It emits typed events (`src/agent/events.ts`). The terminal UI, the JSONL
  tracer and plugins are all listeners, so a web or IDE frontend can reuse the core unchanged.
- **Prompt-cache breaks are explained** (`src/agent/cache-watch.ts`). Per model, the agent keeps hashes of
  the last request's system prompt, tool list and messages. When a response reads clearly fewer cached
  tokens than the previous one (at least 2,048 and 10%), it emits `cache_break` with the cause: bee changed
  the tools, the system prompt or an earlier message (a bug), or nothing changed and the server dropped the
  cache (`server`). Compactions reset the baseline, since they rewrite the history on purpose.
- **Every loop is bounded**: by `maxIterations`, by `maxCostUsd`, and by a guard against repeating the
  identical tool call.

## Provider-neutral messages (src/llm/types.ts)

The agent stores history in a neutral format: system, user, assistant (+ tool calls) and tool messages.
Each provider translates to and from its wire format. Because of that, one conversation can move between
models: from a local Qwen to a LAN Qwen, or to Claude if you allow the cloud.

`AssistantMessage.native` keeps a provider's own form of a turn, such as Anthropic content blocks with
thinking. The provider replays it only when the *same* model continues, because reasoning blocks are tied
to the model and conversation that produced them. History compaction removes `native`, since an edited
transcript should not be replayed verbatim.

## Two ways to call tools

- **native**: the model returns structured `tool_calls` through the API (qwen3, Qwen4-35B, Claude).
- **text**: the model writes `{"name": ..., "arguments": ...}` in its reply (qwen2.5-coder 3B). For these
  models bee describes the tools in the system prompt, sends tool results as plain user messages, and
  parses calls out of the text (`src/llm/text-tool-calls.ts`). Only names of real tools are accepted, so a
  JSON example in an answer is not mistaken for a call.

## Routing (src/routing, optional)

bee uses one fixed model unless the user selects `auto`. Then the agent calls a `ModelSelector`
(`src/agent/model-selector.ts`) once at the start of the turn and keeps its pick for the whole tool loop.
`RoutingSelector` (`src/routing/routing-selector.ts`) is the implementation: classifier, then router. It
is wired in `createSession()`, so the agent core does not depend on the router at all.

The classifier and the router are deliberately separate:

- The **classifier** answers "what does this task need?" It can be a heuristic or a small local LLM
  behind the same `TaskClassifier` interface.
- The **router** answers "which model provides that best within the rules?" It is a pure, deterministic
  function, which makes it easy to unit-test and to explain.

The router has three stages: hard filters, soft scoring, then ranking. Each point added or subtracted is
recorded as a human-readable reason (`bee route`). The scoring prefers the *smallest adequate* model:
meeting the required skill earns full points, and exceeding it costs a little. That way cheap and fast
models handle easy work, and big models are kept for hard work.

Routing is **sticky across turns**. The agent passes the previous turn's selection and the model that
answered it to the selector, which forwards it as `RouteOptions.previous`, and the router keeps it while the task profile (complexity and capabilities) is
unchanged and the model is still eligible. Switching models re-sends the whole conversation without the
prompt cache. When the router does switch, `RoutingDecision.continuity` records why, and the CLI prints
`↪ switched from <model>: <reason>`. `reset()` clears the previous route.

## Context management (src/agent/context.ts)

Before each model call, the agent estimates the size of the next request: the model's real system prompt
(with `AGENTS.md`), the tool definitions and the conversation. When it crosses `compactAt × window`
(minus the reserved output), the agent shrinks the history down to `compactTo × window` (default 0.45),
cheapest step first:

1. clear what old tool calls left behind, keeping the calls themselves (`clearOldToolOutputs`):
   - outputs over 400 chars become a one-line gist of the call and its result
     (`[old output cleared: read_file src/a.ts, 706 lines; …]`); the model can re-run a tool;
   - big inputs of `write_file` (`content`), `edit_file` (`old_string`, `new_string`) and `run_command`
     (`command`) are removed from the call, and the result says so. A written file gets a code-built
     outline: `[content not kept in history: 512 lines, defines retry, Backoff. Read the file if you need
     it.]`. The key is dropped rather than replaced by a placeholder, which a small model might copy into
     its next call. Claude Code clears the inputs of the same tools (`clear_tool_inputs`).

   The last 3 results stay as they are, and fewer when they would take more than a quarter of the window
   (three results at the size limit fill almost half of a small model's window); the newest always stays.
   This step runs only inside compaction, where the history is rewritten anyway: editing history at any
   other moment would lose the prompt cache (or a local server's KV cache) from that point. The system
   prompt tells the model that old outputs and written contents go away, and to read a file again rather
   than answer from memory;
2. summarise the old part with the running model and keep the recent part verbatim (`SummaryCompaction`).
   The summary request is the same system prompt, tools and history the last call sent, plus one
   instruction, so it is read from the prompt cache. The summary message holds the model's structured
   summary (Objective, Requirements, Decisions, Work State, Next Move, Relevant Files, Important Context)
   plus parts built by code: files read and modified, and the user's own messages, newest first. A later
   compaction updates that summary instead of summarising it again. The verbatim part is sized so that it
   fits within the target next to the tool definitions and the summary; if the result is still too big, a
   second pass folds more of it into the summary;
3. drop the oldest exchanges, if no usable summary came back (one retry for an off-template reply), or as
   a last resort after summarising. Dropped messages after a summary are ones it does not cover, so then
   the history may stay above the target, up to the trigger minus room for one tool result, before
   anything is dropped. A `warning` event says what was lost. `DefaultCompaction` is steps 1 and 3 alone.

`/compact [focus]` runs the same steps now, regardless of the thresholds, and always summarises.

The gap between the two thresholds matters: every compaction rewrites the history, and the provider's
prompt cache is lost from that point. Compacting to just under the trigger would compact again on the
next call; compacting well below it makes compactions rare.

If the conversation still doesn't fit, the agent moves to a fallback model with a larger window.

**Estimates are calibrated.** The starting estimate is about 3.5 characters per token. Each response
reports the real input size, cache reads included, and the agent keeps a per-model ratio of real to
estimated (`updateRatio` in `src/llm/tokens.ts`) that corrects every later estimate. Implausible samples,
such as a server that leaves out its cached prefix, are ignored.

**Cache-aware usage.** `Usage` separates uncached input from `cacheReadTokens` and `cacheWriteTokens`
(Anthropic's cache fields, OpenAI-style `prompt_tokens_details.cached_tokens`). Cost uses
`cacheReadCostPerMTok` / `cacheWriteCostPerMTok` when a model sets them, and the CLI shows the hit rate
(`cache 92%`).

**One tool result** may take at most ~15% of the model's usable window (and never more than
`toolOutputMaxChars`), so on a 16k model a long command output no longer fills a third of the window.
Longer output is not simply lost (`fitToolOutput` in `src/agent/tool-results.ts`):

- the model sees a header with the real size, then the start and the end (the middle of a log is rarely
  what matters), as Codex does;
- the full output is saved to `~/.bee/projects/<folder>/tool-output/` and the header names the file, as
  Claude Code and pi do, so the model can `read_file` or `grep` the part it needs. The agent core does no
  I/O: it gets a `saveToolOutput` function from the CLI wiring (`ToolOutputStore`, which also deletes
  files older than 30 days). Read-only tools may open that folder through `Workspace.resolveRead`; no
  tool may write there;
- tools that can stop cleanly stay within the limit themselves: they get it as `ctx.maxOutputChars`.
  `read_file` stops at a line boundary and ends with `[Showing lines 1-180 of 900. Use offset=181 to
  continue.]` (as pi does), instead of having the middle of the file cut out.

The next steps are memory across conversations and session housekeeping (retention, titles).

## Per-folder history (src/session-store.ts)

Like Claude Code, bee keeps what it remembers about a workspace in its own folder,
`~/.bee/projects/<encoded path>/` (`D:\STARTUP\bee` → `D--STARTUP-bee`):

- `history`: prompts typed in the REPL, for ↑/↓ and `/history`.
- `tool-output/`: full outputs that were too long for the model (see "Context management"), kept for
  30 days.
- `<session-id>.jsonl`: one saved conversation per session (a meta line, then one neutral `Message` per
  line). The file is append-only, so the full transcript survives compaction: on the agent's `compaction`
  event the CLI calls `markCompacted`, which appends a `compact` line holding the new model-visible
  history (an interrupt repair appends one too, with strategy `edit`). Resuming starts from the last
  `compact` line; `/resume` replays the whole transcript with a `── compacted here ──` line. Version 1
  files (no `compact` lines) still load. `bee --continue` resumes the latest one, `bee --resume [id]` and
  `/resume` pick one, and `/reset`/`/clear` start a new file while the old one stays resumable.

The store is plain `node:fs` with no dependencies, and it is the only place that touches disk outside
the workspace sandbox — it lives in the CLI wiring, so the agent core stays I/O-free.

## Safety layers

| Layer | Protects against |
|---|---|
| Workspace sandbox | tools reading or writing outside the project (`..`, absolute paths, symlinks); read-only tools may also open saved tool output |
| Permission policy | unreviewed edits or commands (ask / accept-edits / auto / read-only) |
| Command deny-list | catastrophic commands, even in auto mode |
| Web guard (SSRF) | `web_fetch` reaching localhost, private ranges or cloud metadata; every redirect is re-checked |
| Untrusted-content wrapping | web text being mistaken for instructions (`<untrusted-web-content>` + a note in the prompt) |
| Plugin `beforeToolCall` | project-specific rules |
| Untrusted project config | a cloned repo redirecting providers, running plugins/MCP servers or enabling web access |
| Privacy routing | sensitive code reaching a cloud model |

The deny-list is a seatbelt, not a sandbox: a determined model can get around regex rules. When you use
`auto` mode on code you care about, run bee in a container or VM.

## Ideas for next steps

- Streaming output (token-by-token rendering, with the provider interface extended to async iterators).
- Running independent read-only tool calls in parallel.
- `bee bench`: measure each model's real tokens/s and success rate, then calibrate `speed` and `skills`
  automatically from traces.
- Sub-agents: delegate a self-contained search task to a cheap model with its own context.
- An eval suite: a fixed set of tasks to score routing and prompt changes against, instead of judging by
  feel.
