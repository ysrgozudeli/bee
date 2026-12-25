import type { Tool } from "../tools/types.js";

/**
 *  ask          - read tools run freely; every write/execute/network call asks (default)
 *  accept-edits - file edits run freely; commands and network calls still ask
 *  auto         - everything runs (deny-list still applies) — use in a sandbox/container
 *  read-only    - writes and commands are refused (planning / exploring); network calls still ask
 *
 * Network tools (web access) are never free in an interactive mode: a prompt-injected model could otherwise
 * read a secret with read_file and send it out in a URL without anyone seeing it.
 */
export type PermissionMode = "ask" | "accept-edits" | "auto" | "read-only";

export type Answer = "yes" | "no" | "always";

export interface Prompter {
  /** Ask the human. Implementations: terminal prompt, IDE dialog, Slack approval, ... */
  /** Must settle (reject is fine) when `signal` aborts, so an interrupt never waits on the human. */
  ask(request: { tool: string; summary: string; kind: Tool["kind"]; signal?: AbortSignal }): Promise<Answer>;
}

export type Decision = { allowed: true; reason: string } | { allowed: false; reason: string };

export interface PermissionConfig {
  mode: PermissionMode;
  /** Command prefixes that never need approval, e.g. "git status", "npm test". */
  allowedCommands: string[];
  /** Regexes that are always refused, even in auto mode. */
  deniedCommands: string[];
}

/**
 * Decides whether a tool call may run. Order: deny-list → read-only → mode → allow-list → session
 * "always" grants → ask the human. With no prompter (non-interactive runs) anything that would ask is denied.
 */
export class PermissionPolicy {
  private readonly sessionGrants = new Set<string>();
  private readonly denied: RegExp[];

  constructor(
    private readonly config: PermissionConfig,
    private readonly prompter?: Prompter,
  ) {
    this.denied = config.deniedCommands.map((p) => new RegExp(p, "i"));
  }

  get mode(): PermissionMode {
    return this.config.mode;
  }

  async check(tool: Tool<unknown>, args: unknown, signal?: AbortSignal): Promise<Decision> {
    const command =
      tool.name === "run_command" ? String((args as { command?: unknown }).command ?? "") : undefined;

    if (command !== undefined) {
      const hit = this.denied.find((re) => re.test(command));
      if (hit) return { allowed: false, reason: `command matches deny rule ${hit}` };
    }
    if (tool.kind === "read") return { allowed: true, reason: "read-only tool" };
    const approval = tool.approval?.(args);
    if (tool.kind === "network") {
      if (this.config.mode === "auto") return { allowed: true, reason: "auto mode" };
      if (approval?.preapproved) return { allowed: true, reason: approval.preapproved };
      return this.askHuman(tool, args, approval?.key ?? tool.name, signal);
    }
    if (this.config.mode === "read-only") return { allowed: false, reason: "session is read-only" };
    if (this.config.mode === "auto") return { allowed: true, reason: "auto mode" };
    if (this.config.mode === "accept-edits" && tool.kind === "write")
      return { allowed: true, reason: "accept-edits mode" };
    if (
      command !== undefined &&
      this.config.allowedCommands.some((p) => command === p || command.startsWith(p + " "))
    ) {
      return { allowed: true, reason: "allow-listed command" };
    }

    const grantKey =
      command !== undefined ? `run_command:${command.split(/\s+/)[0]}` : (approval?.key ?? tool.name);
    return this.askHuman(tool, args, grantKey, signal);
  }

  private async askHuman(
    tool: Tool<unknown>,
    args: unknown,
    grantKey: string,
    signal?: AbortSignal,
  ): Promise<Decision> {
    if (this.sessionGrants.has(grantKey)) return { allowed: true, reason: "allowed earlier this session" };

    if (!this.prompter) return { allowed: false, reason: "needs approval but session is non-interactive" };
    if (signal?.aborted) return { allowed: false, reason: "interrupted" };
    let answer: Answer;
    try {
      answer = await this.prompter.ask({
        tool: tool.name,
        summary: tool.summarize(args),
        kind: tool.kind,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) return { allowed: false, reason: "interrupted" };
      throw err;
    }
    if (answer === "always") this.sessionGrants.add(grantKey);
    return answer === "no"
      ? { allowed: false, reason: "user declined" }
      : { allowed: true, reason: "user approved" };
  }
}
