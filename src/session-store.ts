import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { Message } from "./llm/types.js";
import { newSessionId } from "./telemetry/trace.js";

/**
 * Per-folder storage, like Claude Code's `~/.claude/projects/<folder>/`: everything bee keeps about a
 * workspace lives in `~/.bee/projects/<encoded workspace path>/`:
 *
 *   history           prompts typed in the REPL (↑/↓), see `PromptHistory`
 *   <session-id>.jsonl one saved conversation per session (`--continue`, `--resume`, `/resume`)
 */

/** `D:\STARTUP\bee` → `D--STARTUP-bee`, `/home/me/bee` → `-home-me-bee`. */
export function encodeWorkspace(workspace: string): string {
  return normalizeWorkspace(workspace).replace(/[^a-zA-Z0-9]/g, "-");
}

/** Resolved, without a trailing separator; on Windows the drive letter is upper-cased (`d:\` = `D:\`). */
export function normalizeWorkspace(workspace: string): string {
  let p = path.resolve(workspace);
  if (p.length > 1 && /[\\/]$/.test(p) && !/^[a-zA-Z]:[\\/]$/.test(p)) p = p.slice(0, -1);
  return p.replace(/^[a-z]:/, (d) => d.toUpperCase());
}

export function projectDir(userDir: string, workspace: string): string {
  return path.join(userDir, "projects", encodeWorkspace(workspace));
}

const sameWorkspace = (a: string, b: string) =>
  process.platform === "win32"
    ? normalizeWorkspace(a).toLowerCase() === normalizeWorkspace(b).toLowerCase()
    : normalizeWorkspace(a) === normalizeWorkspace(b);

interface MetaLine {
  type: "meta";
  /** 1: messages only (the file was rewritten on compaction). 2: append-only, with `compact` lines. */
  version: 1 | 2;
  id: string;
  workspace: string;
  createdAt: string;
}

interface MessageLine {
  type: "message";
  message: Message;
}

/** What a compaction did, as recorded in the session file. */
export interface CompactionInfo {
  strategy: string;
  beforeTokens: number;
  afterTokens: number;
}

/**
 * The model-visible history from here on. Written when the history was compacted, or edited in place for
 * another reason (`strategy: "edit"`, e.g. results added for an interrupted turn); the lines before it stay.
 */
interface CompactLine extends CompactionInfo {
  type: "compact";
  at: string;
  messages: Message[];
}

/** A compaction in the full transcript (`/resume` shows it as a line between the messages). */
export interface CompactMarker extends CompactionInfo {
  type: "compact";
  at: Date;
}

export type TranscriptEntry = Message | CompactMarker;

export const isCompactMarker = (e: TranscriptEntry): e is CompactMarker =>
  (e as { type?: unknown }).type === "compact";

export interface SessionInfo {
  id: string;
  file: string;
  workspace: string;
  createdAt: Date;
  updatedAt: Date;
  /** The first prompt, as a title. */
  title: string;
  /** Messages in the full transcript (compacted ones included). */
  messageCount: number;
  /** How many times the conversation was compacted. */
  compactions: number;
}

export interface SavedSession extends SessionInfo {
  /** What the model sees when the session is resumed: the last compacted history plus what followed. */
  messages: Message[];
  /** Everything that happened, with a marker where each compaction was: for replay, never for the model. */
  transcript: TranscriptEntry[];
}

/**
 * Saves the conversation of one workspace's sessions as JSON lines: a meta line, then one line per message.
 *
 * The file is append-only for its whole life, so the full transcript survives compaction. When the history
 * was compacted (`markCompacted`) or otherwise edited in place, a `compact` line with the new model-visible
 * history is appended; resuming starts from the last one. Writes are best-effort (a read-only home directory
 * never breaks a session). A session with no messages leaves no file behind.
 */
export class SessionStore {
  readonly dir: string;
  private current: { id: string; file: string; createdAt: string };
  /** The messages already in the file, by identity, to detect appends vs. edits. */
  private saved: readonly Message[] = [];

  constructor(
    userDir: string,
    readonly workspace: string,
  ) {
    this.dir = projectDir(userDir, workspace);
    this.current = this.fresh();
  }

  get id(): string {
    return this.current.id;
  }

  get file(): string {
    return this.current.file;
  }

  /** Start a new session (after /reset or /clear). The previous one stays on disk. */
  startNew(): void {
    this.current = this.fresh();
    this.saved = [];
  }

  /** Continue a saved session (pass the same messages to `Agent.restore`): later saves go to its file. */
  adopt(session: SavedSession): void {
    this.current = { id: session.id, file: session.file, createdAt: session.createdAt.toISOString() };
    this.saved = session.messages;
  }

  /**
   * Persist the conversation: appends the messages added since the last save. If the history was edited in
   * place instead, appends it whole as a `compact` line (strategy "edit"). Returns false if it could not be
   * written.
   */
  save(messages: readonly Message[]): boolean {
    const conversation = messages.filter((m) => m.role !== "system");
    if (conversation.length === 0 && this.saved.length === 0 && !existsSync(this.current.file)) return true;
    const isAppend =
      conversation.length >= this.saved.length && this.saved.every((m, i) => conversation[i] === m);
    if (!isAppend) return this.markCompacted(messages, { strategy: "edit", beforeTokens: 0, afterTokens: 0 });
    return this.write(conversation.slice(this.saved.length).map(messageLine).join(""), conversation);
  }

  /**
   * Record that the history was compacted (call it on the agent's `compaction` event, with the compacted
   * messages): appends a `compact` line, keeping everything before it. Returns false if it could not be
   * written.
   */
  markCompacted(messages: readonly Message[], info: CompactionInfo): boolean {
    const conversation = messages.filter((m) => m.role !== "system");
    const line: CompactLine = {
      type: "compact",
      at: new Date().toISOString(),
      strategy: info.strategy,
      beforeTokens: info.beforeTokens,
      afterTokens: info.afterTokens,
      messages: conversation,
    };
    return this.write(JSON.stringify(line) + "\n", conversation);
  }

  /** Appends `text` (after a meta line, for a new file) and remembers `conversation` as saved. */
  private write(text: string, conversation: readonly Message[]): boolean {
    try {
      mkdirSync(this.dir, { recursive: true });
      if (!existsSync(this.current.file)) writeFileSync(this.current.file, this.metaLine() + text);
      else if (text) appendFileSync(this.current.file, text);
      this.saved = [...conversation];
      return true;
    } catch {
      return false;
    }
  }

  /** This workspace's saved sessions, most recently updated first. */
  list(limit = 50): SessionInfo[] {
    return this.files()
      .slice(0, limit * 2) // a few files may belong to another folder with the same encoded name
      .map((f) => readSession(f.file, f.mtime))
      .filter((s): s is SavedSession => s !== undefined && sameWorkspace(s.workspace, this.workspace))
      .slice(0, limit)
      .map(({ messages: _messages, transcript: _transcript, ...info }) => info);
  }

  /** The most recently updated session other than the current one. */
  latest(): SavedSession | undefined {
    const info = this.list(5).find((s) => s.id !== this.current.id);
    return info && this.load(info.id);
  }

  /** Load a session by id or unique id prefix. */
  load(idOrPrefix: string): SavedSession | undefined {
    const hits = this.files().filter((f) => path.basename(f.file, ".jsonl").startsWith(idOrPrefix));
    const exact = hits.find((f) => path.basename(f.file, ".jsonl") === idOrPrefix);
    const f = exact ?? (hits.length === 1 ? hits[0] : undefined);
    const s = f && readSession(f.file, f.mtime);
    return s && sameWorkspace(s.workspace, this.workspace) ? s : undefined;
  }

  private files(): { file: string; mtime: Date }[] {
    if (!existsSync(this.dir)) return [];
    try {
      return readdirSync(this.dir)
        .filter((n) => n.endsWith(".jsonl"))
        .map((n) => {
          const file = path.join(this.dir, n);
          return { file, mtime: statSync(file).mtime };
        })
        .sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
    } catch {
      return [];
    }
  }

  private fresh() {
    const id = newSessionId();
    return { id, file: path.join(this.dir, `${id}.jsonl`), createdAt: new Date().toISOString() };
  }

  private metaLine(): string {
    const meta: MetaLine = {
      type: "meta",
      version: 2,
      id: this.current.id,
      workspace: normalizeWorkspace(this.workspace),
      createdAt: this.current.createdAt,
    };
    return JSON.stringify(meta) + "\n";
  }
}

const messageLine = (message: Message) =>
  JSON.stringify({ type: "message", message } satisfies MessageLine) + "\n";

/**
 * Parses a session file (version 1 or 2); corrupt lines are skipped, a file without a meta line is not a
 * session. The model-visible history starts from the last `compact` line; the transcript keeps everything.
 */
export function readSession(file: string, mtime = new Date()): SavedSession | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let meta: MetaLine | undefined;
  let messages: Message[] = [];
  const transcript: TranscriptEntry[] = [];
  let compactions = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as Partial<MetaLine> | Partial<MessageLine> | Partial<CompactLine>;
      if (v.type === "meta" && typeof (v as MetaLine).id === "string") meta = v as MetaLine;
      else if (v.type === "message" && isMessage((v as MessageLine).message)) {
        const m = (v as MessageLine).message;
        messages.push(m);
        transcript.push(m);
      } else if (v.type === "compact" && Array.isArray((v as CompactLine).messages)) {
        const c = v as CompactLine;
        messages = c.messages.filter(isMessage);
        if (c.strategy === "edit") continue; // a repair, not a compaction: nothing to show
        compactions++;
        transcript.push({
          type: "compact",
          at: new Date(c.at),
          strategy: String(c.strategy),
          beforeTokens: Number(c.beforeTokens) || 0,
          afterTokens: Number(c.afterTokens) || 0,
        });
      }
    } catch {
      // skip a corrupt line (e.g. a write cut short), keep the rest
    }
  }
  if (!meta) return undefined;
  const first = transcript.find((m): m is Message => !isCompactMarker(m) && m.role === "user")?.content ?? "";
  return {
    id: meta.id,
    file,
    workspace: meta.workspace,
    createdAt: new Date(meta.createdAt),
    updatedAt: mtime,
    title: first.replace(/\s+/g, " ").trim() || "(no prompt)",
    messageCount: transcript.filter((m) => !isCompactMarker(m)).length,
    compactions,
    messages,
    transcript,
  };
}

function isMessage(m: unknown): m is Message {
  if (typeof m !== "object" || m === null) return false;
  const { role, content } = m as { role?: unknown; content?: unknown };
  return (
    typeof content === "string" &&
    (role === "user" ||
      role === "tool" ||
      (role === "assistant" && Array.isArray((m as { toolCalls?: unknown }).toolCalls)))
  );
}
