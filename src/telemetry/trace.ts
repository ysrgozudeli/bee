import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { AgentEvent, AgentListener } from "../agent/events.js";

/**
 * Writes every agent event as one JSON line. Traces are the single most useful tool for understanding and
 * debugging an agent: replay what the model saw, why a route was chosen, where tokens and time went.
 * They contain prompts and file contents, so they stay on your machine.
 *
 * One trace file per conversation, named after the saved session's id (`<dir>/<session-id>.jsonl`), so
 * `bee trace <id>` finds the trace of any conversation `bee --resume <id>` can continue. The file is
 * created on the first event: a conversation that never runs a turn leaves nothing behind.
 *
 * Lines are appended synchronously: nothing is lost on a crash, and switching back to a conversation
 * cannot interleave its lines with a write still in flight. Writes are best-effort: a trace that cannot be
 * written never breaks a session.
 */
export class JsonlTracer {
  private _file: string;
  private dirReady = false;

  constructor(
    private readonly dir: string,
    sessionId: string,
  ) {
    this._file = traceFile(dir, sessionId);
  }

  /** The file events are (or will be) written to. */
  get file(): string {
    return this._file;
  }

  readonly listener: AgentListener = (event: AgentEvent) => {
    try {
      if (!this.dirReady) mkdirSync(this.dir, { recursive: true });
      this.dirReady = true;
      appendFileSync(this._file, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
    } catch {
      // best-effort, see above
    }
  };

  /**
   * Write the following events to another conversation's trace (after /reset, /clear or /resume). An
   * existing file is appended to, so a resumed conversation keeps one trace. The previous file is left as is.
   */
  switchTo(sessionId: string): void {
    this._file = traceFile(this.dir, sessionId);
  }

  /** Nothing is buffered; kept so callers can treat the tracer like any other sink. */
  async close(): Promise<void> {}
}

/** Where the trace of session `sessionId` lives. */
export const traceFile = (dir: string, sessionId: string) => path.join(dir, `${sessionId}.jsonl`);

export const newSessionId = () =>
  `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${Math.random().toString(36).slice(2, 8)}`;
