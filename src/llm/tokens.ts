import type { Message, ToolSpec } from "./types.js";

/**
 * Rough token estimate (~3.5 chars/token for code-heavy English). Good enough for routing and compaction
 * decisions; exact counts come back in each response's usage and are what we bill against.
 */
export const estimateTextTokens = (text: string): number => Math.ceil(text.length / 3.5);

export function estimateMessageTokens(m: Message): number {
  let n = 4; // per-message framing overhead
  n += estimateTextTokens(m.content);
  if (m.role === "assistant") {
    for (const c of m.toolCalls) n += estimateTextTokens(c.name + JSON.stringify(c.arguments)) + 8;
  }
  return n;
}

export const estimateConversationTokens = (
  messages: readonly Message[],
  tools: readonly ToolSpec[] = [],
): number =>
  messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0) +
  tools.reduce(
    (sum, t) => sum + estimateTextTokens(t.name + t.description + JSON.stringify(t.parameters)),
    0,
  );

/**
 * Real-to-estimated token ratios outside this range are ignored, not clamped. Real tokenizers land within
 * ~0.75 (English prose) to ~2 (Turkish, CJK) of the 3.5-chars estimate. A far smaller count usually means
 * the provider left out a cached prefix (some local servers report only the tokens they evaluated), and
 * learning from it would make bee think the conversation is smaller than it is.
 */
const MIN_RATIO = 0.6;
const MAX_RATIO = 2.5;
/** Weight of the newest sample: a few calls are enough, and one odd response does not swing it. */
const RATIO_WEIGHT = 0.3;

/**
 * Updates a model's correction factor (real tokens / estimated tokens) from one response. Returns `prev`
 * unchanged for an unusable sample.
 */
export function updateRatio(prev: number | undefined, estimate: number, real: number): number | undefined {
  if (!(estimate > 0) || !(real > 0)) return prev;
  const sample = real / estimate;
  if (sample < MIN_RATIO || sample > MAX_RATIO) return prev;
  return prev === undefined ? sample : prev * (1 - RATIO_WEIGHT) + sample * RATIO_WEIGHT;
}
