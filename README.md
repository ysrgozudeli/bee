# bee 🐝

A small, readable **coding agent**, with optional **multi-criteria model routing**.

bee reads, searches and edits code, runs commands, and verifies its work. You pick one model and every
turn uses it. If you want, `--model auto` lets a router pick a model per task instead. It is also a
codebase meant to be studied: each concept a production coding agent needs is implemented once, plainly,
in its own file.

```
$ bee "test.js fails. Find the bug in calc.js, fix it, and run node test.js"
▸ lan-qwen4-35b  (medium · coding · ctx ~6.4k now/~12.4k expected · normal · local-only · budget low)
  ⚙ read calc.js
  ⚙ read test.js
  ⚙ edit calc.js
  ⚙ $ node test.js
Fixed. The loop condition `i <= numbers.length` read past the end of the array…
— done · 4 step(s) · 6.5k→331 tok · $0
```

## Quick start

Install (Node.js 20.10+; details, model setup and other ways in [docs/INSTALL.md](docs/INSTALL.md)):

```bash
npm install -g https://github.com/ysrgozudeli/bee/releases/latest/download/bee.tgz
```

Then:

```bash
bee init --from-pi             # import LAN/remote models from pi, or `bee init` for a template
bee doctor                     # config sources, provider reachability, tools
bee --model claude-haiku       # pick a model for this run (or set "model" in the config)
bee route "refactor the auth module"   # see which model --model auto would pick, without calling it
bee                            # interactive session
bee "add a --json flag to the CLI"     # one-shot task
```

Requires Node ≥ 20.10. Node 22 or 24 LTS is recommended, because Node 20 is end-of-life.

## Choosing a model

Set `"model"` in `~/.bee/config.json` (`bee init` writes one). Every turn uses that model. Override it for
one run with `--model <alias>`, or in a session with `/model <alias>`. `/model` or `/models` with no argument
opens a picker: move with ↑/↓, choose with Enter, cancel with Esc. `/model default` goes back to the
configured one. If `"model"` is not set, bee uses the first
enabled model whose provider is reachable and prints a hint.

A fixed model has no automatic fallback to other models: if its provider is down, the turn fails (bee
still retries the same model on temporary errors).

**Routing is optional.** Select `auto` (`"model": "auto"`, `--model auto` or `/model auto`) and the router
described below picks a model at the start of every turn. The routing flags (`--privacy`, `--budget`,
`--latency`, `--complexity`, `--capability`) and the `routing` config section only apply to `auto`.

## How routing works (`--model auto`)

Every user turn is first **classified** into a task profile and then **routed** to a model profile.

| Criterion | Values | How bee treats it |
|---|---|---|
| Complexity | low / medium / high | soft: sets the skill level (2/3/4 of 5) a model needs |
| Capability required | general, coding, reasoning, architecture | soft: compared with the model's skill in each area |
| Context size | tokens now + expected growth | **hard** for what is in the conversation now; expected growth only lowers the score |
| Latency requirement | fast / normal | soft: fast/normal/slow models are scored against it |
| Privacy | local-only / cloud-allowed | **hard**: local-only never leaves your machine or LAN |
| Cost budget | low / medium / high | **hard** ceiling on $/MTok, plus a soft penalty for cost |

Hard constraints filter models out. The remaining models are scored, the best one is used, and the rest
form a **fallback chain**. If the chosen model fails or refuses, bee moves to the next one mid-task. When
the conversation outgrows a model's window, bee first compacts the history, then moves up to a model with
a larger window.

The defaults are local-only, low budget and normal latency. With those defaults the cloud is never used
unless you allow it (`--cloud`, `/privacy cloud-allowed`, or config). Privacy is tightened automatically
when a prompt mentions secrets (`.env`, `password`, `api key`…). It is never loosened automatically.

`bee route "<prompt>"` prints the whole decision: the task signals, then every model's score with the
reason for each point gained or lost, or the reason it was rejected.

Two classifiers are available (`routing.classifier`):

- `heuristic` (default): keyword and length rules. Free, instant and explainable.
- `llm`: asks a small local model for complexity and capabilities, and falls back to the heuristic on
  failure. Bee requires this model to be local, because it sees every prompt before the privacy rules
  have been applied.

## Token & cost control

- Routing itself costs no tokens with the heuristic classifier.
- Tool output is capped per model (`agent.toolOutputMaxChars`, at most ~15% of the window). Longer output
  keeps its start and end, and the full output is saved under `~/.bee/projects/<folder>/tool-output/`
  for the model to read or grep. `read_file` stops at a line boundary and says where to continue.
- As the context fills (`agent.compactAt`), old tool output and the big inputs of old write, edit and
  command calls are cleared, and older turns are summarised by the model, keeping recent messages
  verbatim; `/compact [focus]` does it on demand. The saved transcript keeps everything.
- The system prompt and tool list stay identical across turns, so provider prompt caches keep working.
  Claude calls use automatic prompt caching.
  When the cache breaks anyway, the turn footer says so (`cache 4% · missed 18k (server, 7m idle)`), and
  `--verbose` adds a line under the step; a cause starting with `bee:` is a bug worth reporting.
- A loop guard stops models that keep repeating the same tool call.
- `agent.maxCostUsd` is a hard stop for each session. Every turn prints its tokens and cost, and `/cost`
  shows the session total.

## Configuration

Settings are merged in this order, with later ones overriding earlier ones:

1. built-in defaults (`src/config/defaults.ts`)
2. `~/.bee/config.json`
3. `<workspace>/.bee/config.json`

Objects merge deeply and arrays replace each other. Models are keyed by alias, so you can override one
field, for example `{"models": {"qwen3-4b": {"speed": "slow"}}}`.

```jsonc
{
  "model": "lan-qwen4-35b",            // a model alias, or "auto" for routing
  "providers": {
    "lan": { "type": "openai-compatible", "baseUrl": "http://192.168.1.50:11434/v1", "apiKeyEnv": "BEE_LAN_API_KEY" }
  },
  "models": {
    "lan-qwen4-35b": {
      "provider": "lan", "model": "defaultLLM", "locality": "lan",
      "contextWindow": 65536, "maxOutputTokens": 4096, "speed": "normal",
      "skills": { "general": 4, "coding": 4, "reasoning": 4, "architecture": 3 },
      "toolCalling": "native"          // or "text" for models that write tool calls as JSON in plain text
    }
  },
  "routing": { "classifier": "heuristic", "defaults": { "privacy": "local-only", "budget": "low", "latency": "normal" } },
  "agent": { "maxIterations": 30, "maxCostUsd": 2, "compactAt": 0.75 },
  "permissions": { "mode": "ask", "allowedCommands": ["git status", "npm test"], "deniedCommands": ["git\\s+push\\s+.*--force"] },
  "web": { "enabled": true, "search": { "provider": "duckduckgo" } },
  "mcpServers": { "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."], "kind": "read" } },
  "plugins": ["./examples/plugins/audit-and-guard.mjs"]
}
```

Provider types:

- `openai-compatible`: Ollama, LM Studio, llama.cpp, vLLM, LiteLLM, OpenAI, OpenRouter, and anything else
  that speaks the OpenAI Chat Completions API.
- `anthropic`: Claude, through the official SDK. Credentials come from `ANTHROPIC_API_KEY` or `ant auth login`.

**Calibrating.** Skill levels (1–5) and speed are your judgment of each model on *your* hardware, and
routing quality depends on them. Watch `bee route` and the traces, then adjust.

### Permissions

| Mode | Behaviour |
|---|---|
| `ask` (default) | read tools run freely; every edit and command asks `[y]es / [n]o / [a]lways` |
| `accept-edits` | file edits run freely; commands still ask |
| `auto` (`--yes`) | everything runs. The deny-list still applies, so use this in a container or VM |
| `read-only` | edits and commands are refused |

All file tools are confined to the workspace, including through `..` paths and symlinks. A project's own
`.bee/config.json` is untrusted, so it cannot set `providers`, `mcpServers`, `plugins`, `permissions`,
`trace` or `web` unless you pass `--trust-project`. Without that rule, cloning a repository could redirect
your code to someone else's server, run their code, or open a network channel.

### Web access

Off by default. When you set `web.enabled: true` in your user config, two `network`-kind tools join the agent:

- `web_search` — finds pages (DuckDuckGo by default, no key needed; `web.search.provider: "brave"` uses the
  Brave Search API with a key from `web.search.apiKeyEnv`, default `BRAVE_API_KEY`).
- `web_fetch` — reads one URL as text: HTML is converted to readable text, JSON and plain text pass through.

Guards, because fetched content is only as trustworthy as the page:

- **SSRF guard**: only public http(s) hosts are reachable — localhost, private ranges and cloud-metadata
  addresses (`169.254.169.254`) are refused, and every redirect hop is re-checked. Like the command
  deny-list, it is a seatbelt, not a sandbox.
- **Approval**: web calls ask first in every mode except `auto`, because a URL or search query can carry
  data out (think: a page tells the model to read `.env` and fetch `https://evil.example/?d=…`). Answering
  "always" to a `web_fetch` covers that one host for the session; hosts in `web.allowedDomains` are
  pre-approved.
- **Untrusted wrapping**: everything retrieved is wrapped in `<untrusted-web-content>` and the model is
  told to treat it as data, never as instructions.
- `web.allowedDomains` / `web.blockedDomains` (subdomains included) restrict which hosts `web_fetch` may
  reach; `web.maxChars` caps a page, `web.timeoutMs` caps a request.

### Project instructions

bee adds `AGENTS.md` (the cross-tool convention; `CLAUDE.md` when there is no `AGENTS.md`) and `BEE.md`
from the workspace root to the system prompt. Use them for build/test commands, conventions and things to avoid.

## Extending bee

| You want to… | Do this |
|---|---|
| add a tool | `defineTool({ name, description, kind, schema: z.object(...), execute })`, then register it from a plugin |
| observe or log everything | a plugin with `onEvent`, or `agent.on(listener)` when embedding |
| block certain actions | a plugin with `beforeToolCall` that returns a reason |
| use external capabilities | add an MCP server under `mcpServers` (stdio or HTTP) |
| add a model server | a provider entry (most servers are OpenAI-compatible) or implement `LlmProvider` |
| change how `auto` picks a model | tune `routing.policy`, replace `TaskClassifier` / `ModelRouter`, or implement `ModelSelector` |
| change context management | implement `CompactionStrategy` (the default is `SummaryCompaction`) |
| put a UI on it | `createSession()` + `agent.on()`. The core never prints anything |

See `examples/plugins/audit-and-guard.mjs` for a plugin that does all three: adds a tool, writes an audit
log and guards lock files.

## Development

```bash
npm run dev -- route "fix the typo"   # run from source (tsx)
npm run check                         # typecheck + lint + unit tests
npm run test:it                       # end-to-end against your real local/LAN models
```

Traces of every event are written as JSONL to `~/.bee/traces/`. They are the best way to see what the
model actually saw and did: each `model_request` line holds the exact request (system prompt, messages,
tools) and each `model_response` line the full response, tool calls and reasoning included. Run
`bee trace` (or `/trace` inside a session) to open a trace as a readable page in your browser. To watch the
raw HTTP traffic live, put a proxy such as `mitmweb --mode reverse:http://localhost:11434 -p 8089` in
front of a provider and point its `baseUrl` at the proxy.

## Learning path

Read the code in this order. Each file is short and focused.

1. `src/llm/types.ts`: the provider-neutral message model; everything else depends on it.
2. `src/llm/openai-compatible.ts`: what a chat + tools request looks like on the wire.
3. `src/tools/types.ts`, then `src/tools/builtin/*`: how a tool is described to the model and executed safely.
4. `src/agent/agent.ts`: **the agent loop**. Call the model, run tools, feed results back, repeat.
5. `src/routing/*` (optional): the classifier and the multi-criteria router behind `--model auto`.
6. `src/agent/context.ts`: what happens when the context window fills up.
7. `src/permissions/policy.ts`, `src/tools/workspace.ts`: the safety layers.
8. `src/session.ts`: the composition root, where all the pieces are wired together.

`docs/ARCHITECTURE.md` explains the design decisions behind each of these files. New to bee? Start with
`docs/BEGINNER-GUIDE.md` — a walkthrough of the CLI, local storage, tools, web access and every other
component, from zero.
