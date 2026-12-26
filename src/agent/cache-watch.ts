import { createHash } from "node:crypto";
import { TEXT_RESULTS_NUDGE } from "../llm/text-tool-calls.js";
import type { ChatRequest, Message, Usage } from "../llm/types.js";

/** Why a request read fewer cached tokens than the one before it. */
export type CacheBreakCause = "server" | "system" | "tools" | "history";

export interface CacheBreak {
  droppedTokens: number;
  cause: CacheBreakCause;
  /** Cause "history": index of the first changed message, counted without the system prompt. */
  messageIndex?: number;
  role?: Message["role"];
  /** Time since the previous response, for "evicted after 7 min idle (cache TTL?)". */
  idleMs: number;
}

/** What the last answered request looked like, per model: hashes of every part the cache matches on. */
export interface CacheSnapshot {
  systemHash: string;
  toolsHash: string;
  messageHashes: string[];
  cacheRead: number;
  at: number;
}

const hash = (v: unknown) => createHash("sha1").update(JSON.stringify(v)).digest("hex");

/** A text-mode request's last message carries a nudge the next request drops; compare it without. */
const withoutNudge = (m: Message): Message =>
  m.role === "user" && m.content.endsWith(TEXT_RESULTS_NUDGE)
    ? { ...m, content: m.content.slice(0, -TEXT_RESULTS_NUDGE.length) }
    : m;

/** Snapshot of a request as sent. The system prompt is `messages[0]` when its role is "system". */
export function snapshot(
  request: Pick<ChatRequest, "messages" | "tools">,
  usage: Usage,
  at: number,
): CacheSnapshot {
  const [first, ...rest] = request.messages;
  const hasSystem = first?.role === "system";
  const messages = hasSystem ? rest : request.messages;
  return {
    systemHash: hash(hasSystem ? first : null),
    toolsHash: hash(request.tools),
    messageHashes: messages.map((m, i) => hash(i === messages.length - 1 ? withoutNudge(m) : m)),
    cacheRead: usage.cacheReadTokens ?? 0,
    at,
  };
}

/** Smallest drop in cached tokens that counts: covers OpenAI's 1,024-token buckets and re-tokenisation. */
export const breakThreshold = (prevCacheRead: number) => Math.max(2048, 0.1 * prevCacheRead);

/**
 * Compares a response's cached tokens with the previous response on the same model (OpenCode's
 * "likely cache bust"), and names the cause from the digests (as Claude Code does): bee changed the tool
 * list, the system prompt or an earlier message, or the prefix is unchanged and the server dropped it.
 * Undefined when there is no break. Pure.
 */
export function detectBreak(prev: CacheSnapshot | undefined, cur: CacheSnapshot): CacheBreak | undefined {
  if (!prev || prev.cacheRead <= 0) return undefined; // providers that never report cache tokens stay silent
  const droppedTokens = prev.cacheRead - cur.cacheRead;
  if (droppedTokens < breakThreshold(prev.cacheRead)) return undefined;
  const base = { droppedTokens, idleMs: Math.max(0, cur.at - prev.at) };
  if (prev.toolsHash !== cur.toolsHash) return { ...base, cause: "tools" };
  if (prev.systemHash !== cur.systemHash) return { ...base, cause: "system" };
  const changed = prev.messageHashes.findIndex((h, i) => cur.messageHashes[i] !== h);
  if (changed >= 0) return { ...base, cause: "history", messageIndex: changed };
  return { ...base, cause: "server" };
}

/** Keeps one snapshot per model and reports breaks as responses arrive. */
export class CacheWatch {
  private readonly last = new Map<string, CacheSnapshot>();

  /**
   * Record the response to `request` and return the break it shows, if any. `role` is filled in from the
   * request for a "history" break.
   */
  observe(
    model: string,
    request: Pick<ChatRequest, "messages" | "tools">,
    usage: Usage,
    now = Date.now(),
  ): CacheBreak | undefined {
    const cur = snapshot(request, usage, now);
    const found = detectBreak(this.last.get(model), cur);
    this.last.set(model, cur);
    if (found?.cause === "history" && found.messageIndex !== undefined) {
      const offset = request.messages[0]?.role === "system" ? 1 : 0;
      const role = request.messages[found.messageIndex + offset]?.role;
      if (role) found.role = role;
    }
    return found;
  }

  /** Forget the baseline (after a compaction or a new conversation: an expected break). */
  reset(model?: string): void {
    if (model === undefined) this.last.clear();
    else this.last.delete(model);
  }
}
