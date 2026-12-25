import type { Interface } from "node:readline/promises";
import pc from "picocolors";
import { muted } from "./theme.js";
import type { Answer, Prompter } from "../permissions/policy.js";
import type { Screen } from "./screen.js";

/** Asks for tool approval on the terminal, sharing the REPL's readline interface. */
export class TerminalPrompter implements Prompter {
  constructor(
    private readonly rl: Interface,
    private readonly screen?: Screen,
    /** Called with each raw answer, so the REPL can keep "y"/"n" out of prompt history. */
    private readonly onAnswer?: (raw: string) => void,
  ) {}

  async ask(req: { tool: string; summary: string; kind: string; signal?: AbortSignal }): Promise<Answer> {
    const label =
      req.kind === "execute"
        ? pc.red("run")
        : req.kind === "network"
          ? pc.yellow("web")
          : pc.yellow("change");
    // The status line must not redraw over the question while the user is typing.
    this.screen?.pause();
    try {
      for (;;) {
        const raw = await this.rl.question(
          `  ${pc.yellow("?")} ${label} ${pc.bold(req.summary)}\n    allow? ${muted("[y]es / [n]o / [a]lways this session")} `,
          // Ctrl+C aborts the turn; without the signal this question would keep the turn waiting forever.
          req.signal ? { signal: req.signal } : {},
        );
        this.onAnswer?.(raw);
        const a = raw.trim().toLowerCase();
        if (a === "y" || a === "yes") return "yes";
        if (a === "n" || a === "no" || a === "") return "no";
        if (a === "a" || a === "always") return "always";
      }
    } finally {
      this.screen?.resume();
    }
  }
}
