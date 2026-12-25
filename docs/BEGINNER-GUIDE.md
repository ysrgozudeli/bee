# bee — A Beginner's Guide

> **Who this is for:** you can program, but you have never looked inside a coding agent. By the end you will
> know what the six parts of an agent are, how bee implements each one, where to find it in the code, and
> how to watch it work.

Companion docs: [`README.md`](../README.md) (quick start) · [`INSTALL.md`](INSTALL.md) (installing) ·
[`ARCHITECTURE.md`](ARCHITECTURE.md) (module map in depth).

---

## Contents

- [Part 1 · What is a coding agent?](#part-1--what-is-a-coding-agent)
- [Part 2 · Your first five minutes](#part-2--your-first-five-minutes)
- [Part 3 · The six modules](#part-3--the-six-modules)
  - [3.1 Agent loop](#31-agent-loop--the-heartbeat)
  - [3.2 Context management](#32-context-management--what-the-model-can-see)
  - [3.3 Tools](#33-tools--the-hands)
  - [3.4 Memory](#34-memory--what-survives)
  - [3.5 Permissions](#35-permissions--the-brakes)
  - [3.6 Verification](#36-verification--did-it-actually-work)
- [Part 4 · Around the agent](#part-4--around-the-agent): models, config, the CLI, traces
- [Part 5 · Cheat sheets](#part-5--cheat-sheets)
- [Glossary](#glossary)

---

## Part 1 · What is a coding agent?

A language model (LLM) on its own is a **text function**: text in, text out. It cannot open your files, run
your tests or notice that its fix broke something. A **coding agent** is the program around the model that
gives it those abilities, safely, in a loop.

```mermaid
flowchart LR
    subgraph LLM["A bare LLM"]
        Q1[your question] --> M1((model)) --> A1[an answer<br/>you must check yourself]
    end
    subgraph AGENT["A coding agent"]
        Q2[your task] --> M2((model))
        M2 -- "wants a tool" --> T[read · edit · run tests]
        T -- "result" --> M2
        M2 -- "done" --> A2[a verified change]
    end
```

Every coding agent, bee included, is built from the same **six modules**. Keep this picture in mind; the
rest of the guide walks through it box by box.

```mermaid
flowchart TB
    U([You]) <--> CLI[CLI / REPL]
    CLI <--> LOOP

    subgraph CORE["The agent"]
        LOOP["① Agent loop<br/>ask the model, run tools, repeat"]
        CTX["② Context management<br/>what fits in the model's window"]
        TOOLS["③ Tools<br/>read, search, edit, run, web"]
        MEM["④ Memory<br/>what survives between turns and sessions"]
        PERM["⑤ Permissions<br/>what may run without asking"]
        VER["⑥ Verification<br/>did the change actually work?"]
        LOOP --> CTX
        LOOP --> TOOLS
        TOOLS --> PERM
        LOOP --> MEM
        TOOLS --> VER
    end

    LOOP <--> LLM[(LLM provider<br/>Ollama · llama.cpp · Anthropic …)]
```

| Module | One-line job | Analogy |
|---|---|---|
| ① Agent loop | Ask the model, run what it asks for, feed back the results, repeat until done | The heartbeat |
| ② Context management | Decide what the model sees, so it fits in its window | A desk with limited space |
| ③ Tools | Concrete abilities: read, search, edit, run commands, browse | The hands |
| ④ Memory | What survives: within a turn, between turns, between sessions | A notebook |
| ⑤ Permissions | What may happen without asking you | The brakes |
| ⑥ Verification | Checking that the work is actually right | The test drive |

### Three rules you will see everywhere in bee

| Rule | What it means | Why |
|---|---|---|
| **The core never prints** | The agent emits `AgentEvent`s; the terminal, the trace writer and plugins are listeners | You could swap the CLI for an IDE without touching the agent |
| **Errors are data** | A failing tool returns `isError: true` with a message *written for the model* | The model reads the error and fixes its approach; the loop never crashes on a mistake |
| **Everything is confined** | Every file path goes through the `Workspace` sandbox; project config cannot open network channels | A cloned repo or a confused model cannot escape your project |

---

## Part 2 · Your first five minutes

```bash
bee init                 # create ~/.bee/config.json from a template
bee doctor               # check config, providers, tools, project instructions
bee                      # open the interactive session (REPL) in this folder
```

Inside the REPL, try a small real task:

```text
❯ test.js fails. Find the bug in calc.js, fix it and run node test.js
```

What you see while it works:

```text
▸ qwen-coder
  ⚙ read calc.js
  ⚙ read test.js
  ⚙ edit calc.js
  ? edit calc.js                                    [y]es / [n]o / [a]lways
  ⚙ $ node test.js
Fixed. The loop condition `i <= numbers.length` read past the end of the array…
— done · 4 step(s) · 6.5k→331 tok · $0
```

Each `⚙` line is one tool call. The `?` line is a **permission prompt** (§3.5). Now type `/trace`: your
browser opens a page with *exactly* what the model was sent and what it answered at every step. That page
is the best teacher in this guide; keep it open while you read.

---

## Part 3 · The six modules

Every chapter has the same shape: **in one sentence → picture → how bee does it → where in the code → try it
→ what is not there yet.**

---

### 3.1 Agent loop — the heartbeat

**In one sentence:** one *turn* starts with your prompt and keeps calling the model and running the tools
it asks for, until the model answers without asking for a tool.

```mermaid
sequenceDiagram
    autonumber
    actor You
    participant Agent as Agent loop
    participant Model as LLM
    participant Tools as Tools

    You->>Agent: "fix the failing test"
    loop until the model stops asking for tools
        Agent->>Model: system prompt + history + tool list
        Model-->>Agent: text and/or tool calls
        alt tool calls
            Agent->>Tools: run each call (after permission check)
            Tools-->>Agent: results (or errors, as text)
            Note over Agent: results are appended to the history
        else plain answer
            Agent-->>You: final answer
        end
    end
```

#### How bee does it

1. **Pick the model.** One fixed model by default; with `--model auto` a router picks per turn (§4.1).
2. **Fit the context.** If the history is too big for the model, compact it first (§3.2).
3. **Call the model** with the system prompt, the conversation and the tool list.
4. **No tool calls?** The turn is done. **Tool calls?** Run each one, append the results, go to 2.

#### Guardrails: how a turn can end

```mermaid
stateDiagram-v2
    [*] --> Running: your prompt
    Running --> Running: tool calls → results
    Running --> Done: answer without tool calls
    Running --> Aborted: Ctrl+C
    Running --> Stopped: 30 iterations (agent.maxIterations)
    Running --> Stopped: cost limit $2 (agent.maxCostUsd)
    Running --> Stopped: same call repeated again and again (loop guard)
    Running --> Rerouted: provider failed
    Rerouted --> Running: next model in the fallback chain
    Done --> [*]
    Aborted --> [*]
    Stopped --> [*]
```

- **Loop guard.** Small models sometimes repeat the exact same call forever. After 2 identical calls the
  model is told to change approach; if it keeps going, the turn stops.
- **Fallbacks.** If a provider dies mid-turn, bee moves to the next eligible model instead of failing.

#### Interrupts and crashes (new)

Pressing **Ctrl+C** stops the turn cleanly:

- A running command is killed and reported as `[stopped: the user interrupted the command]`, not as a
  confusing exit code.
- Tool calls the model asked for but that never ran get a "Not run: interrupted" result. Providers reject a
  history with an unanswered tool call, so without this every later turn would fail.
- The conversation is **saved after every step** (your prompt, each tool request, each tool result). If the
  terminal is closed or the machine crashes, at most the step that was running is lost. When you resume, a
  call whose result never arrived is marked "may or may not have run", so the model checks before retrying.

Type "continue" after resuming and the model picks up where it stopped.

#### Where in the code

| File | What to look at |
|---|---|
| `src/agent/agent.ts` | `run()`: the whole loop, ~200 lines. Start here. |
| `src/agent/events.ts` | Every `AgentEvent` the loop emits |
| `src/agent/tool-results.ts` | How unanswered tool calls get a result |
| `src/cli/render.ts` | How events become the `⚙` lines you see |

#### Try it

- Give a task, press Ctrl+C during a command, then type `continue`.
- Run `/trace` and count the model calls in one turn: each is one trip around the loop.

---

### 3.2 Context management — what the model can see

**In one sentence:** the model only knows what is in its *context window* this request, so bee decides what
goes in and shrinks the history when it gets too big.

> **Analogy:** a desk. The model can only work with the papers on the desk. Your whole project is in the
> filing cabinet; the agent fetches what is needed (with tools) and clears old papers when the desk is full.

Every request is rebuilt from scratch. The model has **no memory of its own** between requests:

```mermaid
flowchart LR
    SP["System prompt<br/>role · rules · OS & shell<br/>+ AGENTS.md / BEE.md"] --> R
    TL["Tool list<br/>names · descriptions · JSON schemas"] --> R
    H["Conversation history<br/>your prompts · answers · tool calls · tool results"] --> R
    R{{"one request"}} --> M((model))
```

Type `/context` to see how the window is split. A typical picture:

```mermaid
pie title What fills a 32k window (example)
    "System prompt" : 2200
    "Tool list" : 3100
    "Conversation" : 9800
    "Free" : 16900
```

#### Compaction: when the desk is full

When the next request reaches `agent.compactAt` (75%) of the model's window, bee shrinks the history down to
`agent.compactTo` (45%), so the next compaction is far away (each one costs a prompt-cache miss), cheapest steps
first:

```mermaid
flowchart TD
    A[History above 75% of the window?] -->|no| Z[send as is]
    A -->|yes| B["1 · Clear old tool outputs<br/>(keep the 3 most recent; a one-line note says what each was)"]
    B --> C{fits now?}
    C -->|yes| Z
    C -->|no| S["2 · Summarise the old part<br/>(the model writes it; recent messages stay word for word)"]
    S --> D{fits now?}
    D -->|yes| Z
    D -->|no| G["3 · Drop the oldest exchanges<br/>(also if the summary failed)"]
    G --> E{fits now?}
    E -->|yes| Z
    E -->|no| F[try a model with a bigger window, else ask you to /reset]
```

The summary keeps the thread: what you asked for, what was decided, what is done and what comes next. Next
to it, bee itself lists the files that were read and changed and keeps your own messages word for word, so a
small model's summary cannot lose them. Type `/compact` to do this at a good moment yourself (after finishing
a sub-task), or `/compact the parser bug` to say what must stay in detail.

The saved conversation on disk is never shortened: compaction only adds a marker, so `/resume` still shows
everything and continues with exactly what the model had.

A tool result is never left without its call (and vice versa): providers reject such a history.

#### Prompt caching: why bee keeps the beginning stable

Providers cache the **start** of a request. If the system prompt and tool list are identical every time,
only the new messages cost full price, and responses come faster. So bee builds the system prompt **once per
session** and never reorders tools mid-session. That is also why `AGENTS.md` changes apply to the *next*
session, and why switching models mid-conversation is expensive (the new model has nothing cached).

#### Where in the code

| File | What to look at |
|---|---|
| `src/agent/context.ts` | `SummaryCompaction`: the three shrinking steps (`DefaultCompaction` is the model-free fallback) |
| `src/agent/system-prompt.ts` | What goes into the system prompt |
| `src/llm/tokens.ts` | How tokens are estimated |

#### Try it

`/context` before and after a few file reads. `/reset` to empty the desk.

**Not there yet:** summarising old turns with the model (today old exchanges are dropped, not summarised).

---

### 3.3 Tools — the hands

**In one sentence:** a tool is a named function with a schema; the model asks for it by name with
arguments, bee validates and runs it, and the result goes back as text.

#### The built-in tools

| Tool | Kind | What it does |
|---|---|---|
| `read_file` | read | Line-numbered read, `offset`/`limit` paging, binary files refused |
| `list_dir` | read | Directory listing (skips `.git`, `node_modules`, `dist` …) |
| `glob` | read | Find files by pattern: `src/**/*.ts` |
| `grep` | read | Search contents by regex: `path:line: text` |
| `edit_file` | write | Replace an **exact** string; must be unique (or `replace_all`); CRLF preserved |
| `write_file` | write | Create a file, or overwrite one the model has read |
| `run_command` | execute | Shell command: output + exit code, timeout, interruptible |
| `web_search` | network | Search the web (only when `web.enabled`) |
| `web_fetch` | network | Read one URL as text (only when `web.enabled`) |

Plugins and MCP servers can add more (§4.4).

#### Anatomy of a tool

```ts
defineTool({
  name: "read_file",                   // what the model calls
  description: "Read a text file…",     // the model reads this to decide when to use it
  kind: "read",                        // read | write | execute | network → drives permissions
  schema: z.object({ path: z.string() }), // validates arguments; also shown to the model as JSON Schema
  summarize: (a) => `read ${a.path}`,  // the ⚙ line and the approval prompt
  execute(a, ctx) { … },               // does the work; ctx = workspace, abort signal, shell, file tracker
})
```

#### The life of one tool call

```mermaid
flowchart LR
    A[model asks:<br/>edit_file path=calc.js] --> B{arguments valid?<br/>zod schema}
    B -- no --> X1[error text → model]
    B -- yes --> C{plugin veto?}
    C -- yes --> X2[reason → model]
    C -- no --> D{permission?<br/>§3.5}
    D -- denied --> X3[denied → model]
    D -- allowed --> E[execute]
    E --> F[output trimmed to 20k chars<br/>head + tail kept]
    F --> G[tool result → history]
```

Notice that **every failure becomes text for the model**. That is the "errors are data" rule: the model
reads "old_string not found, read the file again" and does exactly that.

#### Safety rails built into the tools

**1. The workspace sandbox.** Every path goes through `Workspace.resolve()`. `..`, absolute paths elsewhere
and symlinks that point outside are refused with a readable error.

**2. Read before you write (new).** The model may only edit or overwrite a file it has read in this
conversation, *and* only if the file has not changed since. This stops it from silently overwriting your
own edits, a formatter's, or a `git checkout`:

```mermaid
stateDiagram-v2
    [*] --> Unknown
    Unknown --> Known: read_file
    Unknown --> Known: write_file (new file)
    Known --> Known: edit_file / write_file by the model
    Known --> Stale: you, a formatter or git change the file
    Stale --> Known: read_file again
    Unknown --> Refused: edit / overwrite
    Stale --> Refused: edit / overwrite
    Refused --> Unknown: "read it first"
```

`/reset` and resuming a conversation forget everything the model had read, so it reads again.

**3. The right shell (new).** Models write bash: `ls`, `grep`, `&&`, `$VAR`. On Windows bee uses **Git
Bash** when Git for Windows is installed, and warns at startup if only `cmd.exe` is available. Set
`agent.shell` (e.g. `"pwsh"`) to override. The system prompt tells the model which shell it has.

#### Where in the code

| File | What to look at |
|---|---|
| `src/tools/types.ts` | `defineTool`, `ToolContext`, `ToolResult` |
| `src/tools/builtin/` | One file per tool family: fs, search, shell, web |
| `src/tools/workspace.ts` | The sandbox |
| `src/tools/file-tracker.ts` | Read-before-write |
| `src/tools/shell.ts` | Git Bash detection |

#### Try it

Edit a file yourself while bee is working on it: its next edit is refused with "changed since you last read
it", and it re-reads the file.

---

### 3.4 Memory — what survives

**In one sentence:** the model forgets everything between requests, so bee keeps memory in four places,
from the current turn to your whole project.

```mermaid
flowchart TB
    subgraph SHORT["Short term: inside the conversation"]
        H[Conversation history<br/>sent with every request]
    end
    subgraph PROJECT["Project memory: read at session start"]
        AG[AGENTS.md / BEE.md<br/>your instructions, build commands, rules]
    end
    subgraph DISK["On disk: survives restarts"]
        S[Saved conversations<br/>~/.bee/projects/&lt;folder&gt;/&lt;id&gt;.jsonl]
        P[Prompt history ↑↓<br/>~/.bee/projects/&lt;folder&gt;/history]
        T[Traces<br/>~/.bee/traces/&lt;id&gt;.jsonl]
    end
    H -- saved after every step --> S
    S -- /resume, -c, -r --> H
    AG -- appended to the system prompt --> H
```

| Memory | Lives in | Lifetime | You use it with |
|---|---|---|---|
| Conversation | the agent, in RAM | until `/reset` or exit | just keep talking |
| Project instructions | `AGENTS.md` (or `CLAUDE.md` if there is no `AGENTS.md`), `BEE.md` in the workspace root | forever, you edit it | write rules the agent must follow |
| Saved conversations | `~/.bee/projects/<folder>/<id>.jsonl` | forever | `/resume`, `bee -c`, `bee -r <id>` |
| Prompt history | `~/.bee/projects/<folder>/history` | last 1000 prompts | `↑` / `↓`, `/history` |
| Traces | `~/.bee/traces/<id>.jsonl` | forever | `/trace`, `bee trace <id>` |

`<folder>` is your workspace path with every non-alphanumeric character replaced by `-`, e.g.
`D:\STARTUP\bee` → `D--STARTUP-bee` (the same convention as Claude Code's `~/.claude/projects/`).

**One id per conversation.** A conversation's saved file and its trace share the same id. `/reset` starts a
new id; `/resume <id>` continues the old file *and* the old trace.

#### Writing a good `AGENTS.md`

```markdown
# Working on my-app
- `npm run check` runs typecheck, lint and tests. Run it before saying you are done.
- Never edit files in `generated/`.
- Use `pnpm`, not `npm install`.
```

Short, concrete, and about *this* project. It is read once per session.

**Not there yet:** memory the agent writes itself (learned facts that carry over between conversations).
Today long-term memory is what you put in `AGENTS.md`.

---

### 3.5 Permissions — the brakes

**In one sentence:** every tool has a *kind*, and the permission mode decides which kinds run freely and
which ask you first.

#### The four modes

| Mode | read | write | execute | network | Use it when |
|---|:-:|:-:|:-:|:-:|---|
| `ask` *(default)* | ✅ | ❓ | ❓ | ❓ | Normal work: you approve each change |
| `accept-edits` | ✅ | ✅ | ❓ | ❓ | You trust the edits but want to see commands |
| `read-only` | ✅ | ⛔ | ⛔ | ❓ | Exploring or asking questions about code |
| `auto` (`-y`) | ✅ | ✅ | ✅ | ✅ | Scripts and CI; the deny-list still applies |

✅ runs · ❓ asks you · ⛔ refused

Set it with `--mode <mode>` or `permissions.mode` in config.

#### How one decision is made

```mermaid
flowchart TD
    A[tool call] --> B{matches deniedCommands?}
    B -- yes --> NO[⛔ refused, always]
    B -- no --> C{kind = read?}
    C -- yes --> YES[✅ run]
    C -- no --> N{kind = network?}
    N -- yes --> N1{auto mode or<br/>pre-approved host?}
    N1 -- yes --> YES
    N1 -- no --> ASK
    N -- no --> D{read-only mode?}
    D -- yes --> NO
    D -- no --> E{auto mode, or accept-edits<br/>and kind = write?}
    E -- yes --> YES
    E -- no --> F{allowedCommands prefix<br/>or an earlier 'always'?}
    F -- yes --> YES
    F -- no --> ASK[❓ ask you]
    ASK --> G{no one to ask?<br/>non-interactive run}
    G -- yes --> NO
```

At the prompt: **`y`** allows once, **`n`** refuses (the model is told and adapts), **`a`** allows this and
remembers it for the session (per command prefix, or per host for web fetches).

#### Why `network` is special

Reading your project is harmless, but a URL or search query *sends data out*. A model tricked by a malicious
file could read a secret and put it in a URL. So web tools ask even in `accept-edits` and `read-only`, and
`web_fetch` refuses private addresses (`localhost`, `10.x`, `192.168.x`, cloud metadata `169.254.169.254`),
re-checking every redirect.

#### A cloned repo is not trusted

A project's `.bee/config.json` may **not** set `providers`, `mcpServers`, `plugins`, `permissions`, `trace`
or `web`, unless you pass `--trust-project`. Otherwise cloning a repo could redirect your code to someone
else's server.

> **Honest limit:** permissions are a seatbelt, not a sandbox. An approved command runs with *your* user's
> rights. For untrusted work, run bee inside a container or VM.

#### Where in the code

`src/permissions/policy.ts` (the decision), `src/config/load.ts` (`PROJECT_FORBIDDEN`),
`src/tools/builtin/web-tools.ts` (the SSRF guard).

---

### 3.6 Verification — did it actually work?

**In one sentence:** an agent is only useful if its changes are *checked*, and today bee relies on the model
to check its own work, with three helpers.

```mermaid
flowchart LR
    E[edit code] --> V{verify}
    V -- "run tests / build / program" --> R{passed?}
    R -- no --> E
    R -- yes --> D[report what changed<br/>and how it was verified]
```

#### What bee does today

| Helper | How it helps |
|---|---|
| **The system prompt** | Tells the model: after changing code, build and run the relevant tests; when done, say how you verified it |
| **Honest tool results** | `run_command` returns the real exit code and output, so a failing test is visible to the model |
| **`AGENTS.md`** | You name the check command (`npm run check`), so the model knows *what* to run |

And for **you** to verify the agent:

| Tool | What it shows |
|---|---|
| `/trace` | Every request and response; did it really run the tests, or just say so? |
| `git diff` | What actually changed on disk |
| `/cost`, `/context` | What it spent and what it saw |

#### What is coming: hooks

Today nothing *forces* verification: a model can still say "done" without running anything, small local
models especially. The planned fix is **hooks**, shell commands
bee runs at fixed points:

```mermaid
sequenceDiagram
    participant Model
    participant Agent
    participant Hook as Your hook

    Model->>Agent: edit_file src/app.ts
    Agent->>Hook: after_tool: prettier + eslint src/app.ts
    Hook-->>Agent: 2 lint errors
    Agent->>Model: result + "lint: 2 errors"
    Model->>Agent: "Done!"
    Agent->>Hook: turn_end: npm run check
    Hook-->>Agent: 1 test failing
    Agent->>Model: "Not done: 1 test fails"
    Model->>Agent: fixes it, runs check again
```

---

## Part 4 · Around the agent

### 4.1 Models and providers

| Piece | What it is |
|---|---|
| **Provider** | An endpoint: `openai-compatible` (Ollama, llama.cpp, LiteLLM …) or `anthropic` |
| **Model alias** | A name you choose (`qwen-coder`) → provider + model id + context window + skills |
| **Fixed model** *(default)* | One model for the whole session: `model` in config, `-m`, or `/model` |
| **`auto`** *(optional)* | A router picks per turn from complexity, capability, context size, latency, privacy and budget |

```mermaid
flowchart LR
    P[prompt] --> C[classifier<br/>how hard? what kind?]
    C --> R[router<br/>hard filters → scores]
    R --> W[winner answers]
    R --> F[the rest = fallback chain]
```

`bee route "<prompt>"` shows the router's table without calling any model. With `auto`, bee is **sticky**:
it keeps the previous model when the task looks the same, because switching re-sends the whole conversation
uncached. `/model` saves your choice to `~/.bee/config.json` for the next session.

### 4.2 Configuration in three layers

```mermaid
flowchart LR
    D[built-in defaults] --> U["~/.bee/config.json<br/>(yours)"] --> PR["&lt;project&gt;/.bee/config.json<br/>(untrusted parts ignored)"] --> E[effective config]
```

Later layers win. Objects merge deeply; arrays replace. `${ENV_VAR}` works in strings. `bee config` prints
the result.

| Section | What it controls |
|---|---|
| `model` | Default model alias, or `auto` |
| `providers`, `models` | Endpoints and model aliases |
| `agent` | `maxIterations` (30), `maxCostUsd` (2), `toolOutputMaxChars` (20k), `commandTimeoutSeconds` (120), `shell`, `compactAt` (0.75), `compactTo` (0.45), `keepRecentTokens` (15k) |
| `permissions` | `mode`, `allowedCommands` (prefixes), `deniedCommands` (regexes, always enforced) |
| `web` | Web access (off by default) |
| `routing` | Only for `auto` |
| `mcpServers`, `plugins` | Extra tools |
| `trace`, `ui`, `retry` | Traces, accent colour, provider retries |

### 4.3 The CLI

| Command | What it does |
|---|---|
| `bee` | Interactive session in this folder |
| `bee "task"` | One-shot: run a task, print the result, exit |
| `bee -c` / `bee -r [id]` | Continue the latest / a chosen conversation |
| `bee trace [id]` | Open a conversation's trace (latest by default) |
| `bee route "prompt"` | Show which model `auto` would pick |
| `bee models` · `bee doctor` · `bee config` · `bee init` | Inspect and set up |

**Slash commands** (type `/` for the menu; ↑↓ to pick, Enter to run, Esc to close):

| Conversation | Model | Session |
|---|---|---|
| `/reset` (`/new`), `/clear` | `/model`, `/models` | `/cost`, `/context` |
| `/resume [id]`, `/history`, `/compact [focus]` | `/route`, `/privacy`, `/budget`, `/latency` | `/trace`, `/help`, `/exit` |

**Keys:** `↑`/`↓` prompt history · `\` at line end for a new line · `Ctrl+C` interrupts (twice quits) ·
`Ctrl+D` quits · `/help` lists the rest.

### 4.4 Extending bee

- **Plugins**: an ES module listed in `plugins`; it can add tools, watch every event (`onEvent`) and veto
  calls (`beforeToolCall`). See `examples/plugins/`.
- **MCP servers**: tools from any Model Context Protocol server appear as `mcp__<server>__<tool>`.

### 4.5 Watching the agent: traces

```mermaid
flowchart LR
    A[Agent] -- every AgentEvent --> T["~/.bee/traces/&lt;id&gt;.jsonl"]
    T -- /trace or bee trace id --> H[readable HTML page<br/>one card per turn]
```

The page shows, per turn: the exact request (system prompt, new messages highlighted, tools offered), the
full response (including reasoning), every tool call with its output, timings, tokens and cost. Traces
contain your code, so they never leave your machine.

---

## Part 5 · Cheat sheets

### "I want to …"

| I want to … | Do this |
|---|---|
| start fresh | `/reset` (the old conversation stays resumable) |
| continue yesterday's work | `bee -c`, or `bee -r` to pick |
| see why the agent did something | `/trace` |
| see what is eating the context | `/context`, then `/compact` to free it |
| stop it asking about every edit | `--mode accept-edits` |
| only let it read | `--mode read-only` |
| teach it my project's rules | write `AGENTS.md` in the project root |
| use a different shell | `"agent": { "shell": "pwsh" }` in `~/.bee/config.json` |
| let it browse | `"web": { "enabled": true }` in `~/.bee/config.json` |

### Reading order for the code

```mermaid
flowchart LR
    A["src/session.ts<br/>wires everything<br/>(start here)"] --> B["src/agent/agent.ts<br/>the loop"] --> C["src/tools/<br/>the tools"] --> D["src/permissions/policy.ts<br/>the brakes"] --> E["src/cli/main.ts<br/>the UI"]
```

The codebase is deliberately small enough to read end to end in an afternoon.

---

## Glossary

| Term | Meaning |
|---|---|
| **Turn** | One prompt from you, and everything the agent does until it answers |
| **Iteration** | One model call inside a turn |
| **Tool call** | The model asking to run a tool, with arguments |
| **Context window** | The maximum tokens a model can see in one request |
| **Token** | The unit models count text in (roughly ¾ of a word) |
| **Compaction** | Shrinking the history so it fits the window |
| **Prompt caching** | Providers reusing the unchanged start of a request: cheaper and faster |
| **System prompt** | Instructions sent first in every request: role, rules, environment |
| **Workspace** | The folder bee works in; tools cannot leave it |
| **Provider** | The server that runs the model (Ollama, Anthropic …) |
| **Trace** | A JSONL log of every event in a conversation |
| **Hook** | *(planned)* your command, run by bee at a fixed point in the loop |

Welcome aboard. 🐝
