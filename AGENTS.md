# Working on bee

bee is a TypeScript (ESM, Node ≥ 20.10) coding agent. Read `docs/ARCHITECTURE.md` before larger changes.

## Commands
- `npm run check`: typecheck, lint and unit tests. Run it before considering a change done.
- `npm run dev -- <args>`: run the CLI from source, e.g. `npm run dev -- route "fix the typo"`.
- `npm run test:it`: end-to-end against real local models (needs Ollama or the LAN model).

## Conventions
- Relative imports end in `.js` (NodeNext ESM). Use `import type` for type-only imports.
- The agent core (`src/agent`, `src/routing`, `src/llm`, `src/tools`) must not print. Emit an `AgentEvent`
  and render it in `src/cli/render.ts`.
- Tools return errors as `ToolResult`s with `isError: true`, written for the model to read. Throw only
  `ToolError` for expected failures.
- Every file path a tool touches goes through `Workspace.resolve` (`resolveRead` for read-only tools,
  which may also open saved tool output).
- The router stays pure (no I/O). Availability information is passed in.
- New behaviour needs a unit test. Use `FakeProvider` from `test/helpers.ts` to script model responses.
- Keep the system prompt and tool list stable within a session (for prompt caching).
