import { estimateConversationTokens, estimateMessageTokens, estimateTextTokens } from "../llm/tokens.js";
import type { Message, ToolCall, ToolSpec } from "../llm/types.js";

export interface CompactionInput {
  messages: readonly Message[];
  /** Tool definitions sent with each request (empty for text-mode models, whose tools are in the prompt). */
  tools: readonly ToolSpec[];
  /** Shrink history + tool definitions to at most this many (estimated) tokens. */
  targetTokens: number;
  /**
   * After a summary, the history may stay above `targetTokens` up to this size rather than lose recent
   * messages the summary does not cover (the agent passes its trigger minus room for one tool result).
   * Defaults to `targetTokens`.
   */
  ceilingTokens?: number;
  /**
   * The most history + tool definitions a summary request may carry (the window minus the system prompt and
   * the reserved output). Without it the request is not size-checked.
   */
  requestBudget?: number;
  /** The model's usable window (context window minus reserved output), to size the parts kept verbatim. */
  windowTokens?: number;
  /** Upper bound for the recent messages kept verbatim; the effective value is at most 25% of the window. */
  keepRecentTokens?: number;
  /**
   * Asks the model for a summary: sends `messages` (the same history the last call sent, or a prefix of it)
   * plus one user message with `instruction`, and returns the reply. Provided by the agent.
   */
  summarize?: (messages: Message[], instruction: string) => Promise<string>;
  /** From `/compact <focus>`: what the summary should keep in detail. */
  focus?: string;
  /** `/compact`: summarise even when clearing old tool outputs alone would be enough. */
  force?: boolean;
  signal?: AbortSignal;
}

export interface CompactionResult {
  /** The new history; the input array itself when nothing had to change. */
  messages: readonly Message[];
  beforeTokens: number;
  afterTokens: number;
  strategy: string;
  /** True when the old part of the conversation was replaced by a model-written summary. */
  summarized: boolean;
  /** Things the user should know (a summary that failed and was replaced by dropping messages). */
  warnings: string[];
}

/** Shrinks a conversation that no longer fits. `compact` never mutates its input. */
export interface CompactionStrategy {
  compact(input: CompactionInput): Promise<CompactionResult>;
}

const KEEP_RECENT_TOOL_RESULTS = 3;
const CLEAR_ABOVE_CHARS = 400;
/** Tool outputs in the part being summarised are clipped to this when the summary request is too big. */
const SUMMARY_TOOL_OUTPUT_CHARS = 2000;
const DEFAULT_KEEP_RECENT_TOKENS = 15_000;
const KEEP_RECENT_WINDOW_SHARE = 0.25;
const USER_MESSAGES_WINDOW_SHARE = 0.1;
/** One user message is cut to this many characters in `<user-messages>`. */
const USER_MESSAGE_MAX_CHARS = 4000;
/** Room planned for the model-written part of a summary when choosing how much to keep verbatim. */
const SUMMARY_ALLOWANCE_TOKENS = 1500;
const SUMMARY_ALLOWANCE_WINDOW_SHARE = 0.1;

export const SUMMARY_HEADER = "[bee: summary of the earlier conversation]";

const READ_TOOLS = new Set(["read_file"]);
const MODIFY_TOOLS = new Set(["write_file", "edit_file"]);

// ---- the two cheap steps, shared by both strategies ---------------------------------------------------------

/**
 * Big arguments of old calls that need not stay in the history: what was written is in the file (read it
 * again), and a command's output says what it did. Claude Code clears the inputs of the same tools (Write,
 * Edit, Bash) when it clears old tool results.
 */
const CLEARABLE_INPUTS: Readonly<Record<string, readonly string[]>> = {
  write_file: ["content"],
  edit_file: ["old_string", "new_string"],
  run_command: ["command"],
};

/**
 * Clears what old tool calls left in the history, keeping the calls themselves, so the model knows what it
 * did and can run a call again:
 *  - results over 400 chars become a one-line gist of the call and its result
 *    (`[old output cleared: read_file src/a.ts, 706 lines; …]`);
 *  - big inputs of write_file, edit_file and run_command are removed from the call (the key is dropped, not
 *    replaced by a placeholder a small model might copy), and the result says so.
 * The last 3 results stay as they are, and fewer when they would take more than a quarter of the window
 * (`windowTokens`): on a small model three results at the size limit would fill half of it. The newest
 * result always stays. Runs only during compaction, when the history is rewritten anyway, so it costs no
 * extra prompt-cache misses. Returns the same array when nothing changed.
 */
export function clearOldToolOutputs(
  messages: readonly Message[],
  opts: { windowTokens?: number } = {},
): readonly Message[] {
  const calls = new Map<string, { call: ToolCall; at: number }>();
  messages.forEach((m, at) => {
    if (m.role === "assistant") for (const call of m.toolCalls) calls.set(call.id, { call, at });
  });
  const toolIdx = messages.flatMap((m, i) => (m.role === "tool" ? [i] : []));
  const old = toolIdx.slice(0, toolIdx.length - keptResults(messages, toolIdx, calls, opts.windowTokens));
  let out: Message[] | undefined;
  for (const i of old) {
    const m = messages[i]!;
    if (m.role !== "tool") continue;
    const found = calls.get(m.toolCallId);
    let content = m.content;
    if (content.length > CLEAR_ABOVE_CHARS && !content.startsWith("[old output"))
      content = toolGist(found?.call, m.toolName, content, m.isError);
    const cleared = found && clearInputs(found.call);
    if (cleared) {
      content += `\n${cleared.note}`;
      out ??= [...messages];
      const owner = out[found.at]!;
      if (owner.role === "assistant")
        out[found.at] = {
          ...owner,
          toolCalls: owner.toolCalls.map((c) => (c.id === found.call.id ? cleared.call : c)),
        };
    }
    if (content === m.content) continue;
    out ??= [...messages];
    out[i] = { ...m, content };
  }
  return out ?? messages;
}

/** How many of the newest tool results stay verbatim: at most 3, within a quarter of the window. */
function keptResults(
  messages: readonly Message[],
  toolIdx: readonly number[],
  calls: ReadonlyMap<string, { call: ToolCall }>,
  windowTokens: number | undefined,
): number {
  const budget = windowTokens ? windowTokens * KEEP_RECENT_WINDOW_SHARE : Infinity;
  let kept = 0;
  let used = 0;
  for (let k = toolIdx.length - 1; k >= 0 && kept < KEEP_RECENT_TOOL_RESULTS; k--) {
    const m = messages[toolIdx[k]!]!;
    if (m.role !== "tool") break;
    const call = calls.get(m.toolCallId)?.call;
    const tokens = estimateTextTokens(m.content) + (call ? estimateTextTokens(inputText(call)) : 0);
    if (kept > 0 && used + tokens > budget) break;
    kept++;
    used += tokens;
  }
  return kept;
}

/** The clearable inputs of a call, joined (empty for tools without any). */
const inputText = (call: ToolCall): string =>
  (CLEARABLE_INPUTS[call.name] ?? [])
    .map((k) => call.arguments[k])
    .filter((v): v is string => typeof v === "string")
    .join("\n");

/** The call without its big inputs, and the note for its result; undefined when there is nothing to clear. */
function clearInputs(call: ToolCall): { call: ToolCall; note: string } | undefined {
  const keys = CLEARABLE_INPUTS[call.name];
  const text = inputText(call);
  if (!keys || text.length <= CLEAR_ABOVE_CHARS) return undefined;
  const args = { ...call.arguments };
  for (const k of keys) delete args[k];
  let note: string;
  if (call.name === "write_file") {
    const lines = text.split("\n").length;
    const names = outline(text);
    note =
      `[content not kept in history: ${lines} line${lines === 1 ? "" : "s"}` +
      `${names ? `, defines ${names}` : ""}. Read the file if you need it.]`;
  } else if (call.name === "edit_file") {
    note = "[old_string and new_string not kept in history. Read the file if you need it.]";
  } else {
    note = `[command not kept in history: ${oneLine(text, 80)}]`;
  }
  return { call: { ...call, arguments: args }, note };
}

/** Top-level declarations (TS/JS, Python, Rust, Go, Java/Kotlin...), matched at the start of a line. */
const DECLARATION =
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:(?:public|private|protected|internal|abstract|static|final|sealed|data|async|pub(?:\([^)]*\))?)\s+)*(?:function\*?|class|interface|type|enum|const|let|var|def|fn|func|struct|trait|object|record|module)\s+([A-Za-z_$][\w$]*)/;
const OUTLINE_MAX_NAMES = 8;

/**
 * The names a written file declares at top level (`retry, Backoff, DEFAULT_TIMEOUT`), built by code so it
 * cannot be wrong about what is there; it tells the model which file to read for a later question.
 */
export function outline(text: string): string {
  const names: string[] = [];
  for (const line of text.split("\n")) {
    const name = DECLARATION.exec(line)?.[1];
    if (name && !names.includes(name)) names.push(name);
  }
  const shown = names.slice(0, OUTLINE_MAX_NAMES).join(", ");
  return names.length > OUTLINE_MAX_NAMES ? `${shown}, …` : shown;
}

/** `[old output cleared: run_command npm test, exit 1]`: what was called and what came back, in one line. */
export function toolGist(
  call: ToolCall | undefined,
  toolName: string,
  output: string,
  isError: boolean,
): string {
  const args = call?.arguments ?? {};
  const main = ["path", "command", "pattern", "url", "query"]
    .map((k) => args[k])
    .find((v): v is string => typeof v === "string");
  const target = main ? ` ${oneLine(main, 80)}` : "";
  const exit = /\[exit code (-?\d+|null)\]\s*$/.exec(output);
  const lines = output.split("\n").length;
  const what = exit
    ? `exit ${exit[1]}, ${lines} lines`
    : `${lines} line${lines === 1 ? "" : "s"}${isError ? ", error" : ""}`;
  return `[old output cleared: ${toolName}${target}, ${what}; run it again if you need it]`;
}

/**
 * Drops the oldest messages after the head (everything up to the first user message, which holds the task
 * or the summary) until the history fits, never leaving a tool result without its call. Returns undefined
 * when nothing had to be dropped.
 */
function dropOldest(messages: Message[], tools: readonly ToolSpec[], targetTokens: number) {
  if (estimateConversationTokens(messages, tools) <= targetTokens) return undefined;
  const firstUser = messages.findIndex((m) => m.role === "user");
  const head = messages.slice(0, firstUser + 1);
  let tail = messages.slice(firstUser + 1);
  let dropped = 0;
  while (tail.length > 2 && estimateConversationTokens([...head, ...tail], tools) > targetTokens) {
    tail = tail.slice(1);
    dropped++;
    while (tail.length > 2 && tail[0]!.role === "tool") {
      tail = tail.slice(1);
      dropped++;
    }
  }
  if (dropped === 0) return undefined;
  const note = `\n\n[bee: ${dropped} earlier messages were removed to fit the context window.]`;
  const last = head[head.length - 1];
  if (last?.role === "user") head[head.length - 1] = { ...last, content: last.content + note };
  return { messages: [...head, ...tail], dropped };
}

/**
 * Provider-native assistant payloads are dropped whenever history is edited: APIs that bind reasoning blocks
 * to an exact transcript (e.g. Anthropic thinking) may reject an edited one.
 */
const withoutNative = (messages: readonly Message[]): Message[] =>
  messages.map((m) => (m.role === "assistant" && m.native ? { ...m, native: undefined } : m));

/**
 * Context management without a model, cheapest step first:
 *  1. clear old tool outputs (they are usually the bulk, and the model can re-run a tool);
 *  2. drop the oldest exchanges, keeping the first user request and recent turns.
 * The fallback of `SummaryCompaction`, and usable on its own.
 */
export class DefaultCompaction implements CompactionStrategy {
  async compact(input: CompactionInput): Promise<CompactionResult> {
    const { tools, targetTokens } = input;
    const beforeTokens = estimateConversationTokens(input.messages, tools);
    let out = [...clearOldToolOutputs(input.messages, windowOf(input))];
    const steps = ["clear-tool-output"];
    const drop = dropOldest(out, tools, targetTokens);
    if (drop) {
      out = drop.messages;
      steps.push(`drop-oldest(${drop.dropped})`);
    }
    return {
      messages: sameMessages(out, input.messages) ? input.messages : withoutNative(out),
      beforeTokens,
      afterTokens: estimateConversationTokens(out, tools),
      strategy: steps.join(" + "),
      summarized: false,
      warnings: [],
    };
  }
}

// ---- summarising compaction ---------------------------------------------------------------------------------

/**
 * Where the verbatim part starts: walking back from the end, keep about `keepTokens` of messages, then cut at
 * the next user or assistant message, so a tool result is never separated from its call. If no such message
 * follows, cut at the last one before (the in-flight exchange stays whole). Returns 0 when there is nothing
 * before the cut to summarise.
 */
export function findCutPoint(messages: readonly Message[], keepTokens: number): number {
  let kept = 0;
  let ideal = messages.length;
  while (ideal > 0) {
    const t = estimateMessageTokens(messages[ideal - 1]!);
    if (kept + t > keepTokens) break;
    kept += t;
    ideal--;
  }
  const isBoundary = (i: number) => messages[i]!.role === "user" || messages[i]!.role === "assistant";
  for (let i = ideal; i < messages.length; i++) if (isBoundary(i)) return i;
  for (let i = Math.min(ideal, messages.length) - 1; i > 0; i--) if (isBoundary(i)) return i;
  return 0;
}

export const isSummaryMessage = (m: Message): boolean =>
  m.role === "user" && m.content.startsWith(SUMMARY_HEADER);

const SECTIONS =
  "## Objective        one or two sentences: what the user is trying to accomplish\n" +
  '## Requirements     constraints, preferences and scope stated by the user, or "(none)"\n' +
  '## Decisions        decisions already made and why, or "(none)"\n' +
  '## Work State       ### Completed / ### Active / ### Blocked, each a list or "(none)"\n' +
  '## Next Move        ordered next actions, or "(none)"\n' +
  "## Relevant Files   at most 15 files another agent must open to continue, most important first, each with why\n" +
  "## Important Context facts the next agent cannot continue without and cannot easily find on its own";

const RULES =
  "Rules:\n" +
  "- Terse single-line bullets, no prose paragraphs.\n" +
  "- Prefer short references over restating what can be recovered from the code or the files listed.\n" +
  "- Preserve exact file paths, symbols, commands, error strings, URLs and identifiers.\n" +
  "- Carry forward only user requests that are still open, in their exact wording.\n" +
  "- Preserve workflow state: uncommitted, committed, pushed.\n" +
  "- Do not continue the task or call tools. Return only the summary.";

/** The instruction for the summary request (adapted from OpenCode's). */
export function summaryInstruction(opts: { update: boolean; focus?: string | undefined }): string {
  const intro = opts.update
    ? "Update the existing summary in the conversation above into one consolidated summary that will be " +
      "given to another agent to resume the work. Newer history takes precedence; move completed work out " +
      "of Active, remove resolved blockers and answered questions, keep what is still open."
    : "Summarize the conversation above into a structured summary that will be given to another agent to " +
      "resume the work.";
  const focus = opts.focus?.trim()
    ? `\n\nKeep everything about ${opts.focus.trim()} in detail; the rest briefly.`
    : "";
  return (
    `${intro} Summarize only what the user and the assistant said and did; leave out AGENTS.md, environment ` +
    `details and other setup, which the next agent receives separately.${focus}\n\n` +
    `${SECTIONS}\n\n${RULES}`
  );
}

const RETRY_REMINDER =
  "\n\nYour previous reply did not follow the template. Reply with only the summary, using exactly these " +
  "headings: ## Objective, ## Requirements, ## Decisions, ## Work State, ## Next Move, ## Relevant Files, " +
  "## Important Context.";

const REQUIRED_HEADINGS = ["objective", "work state", "next move"];

/** The model's reply, cleaned; undefined if it does not follow the template. */
function parseSummary(reply: string): string | undefined {
  let text = reply.trim();
  const tagged = /<summary>([\s\S]*?)(?:<\/summary>|$)/i.exec(text);
  if (tagged) text = tagged[1]!.trim();
  const headings = [...text.matchAll(/^#{1,3}\s*(.+?)\s*$/gm)].map((m) => m[1]!.toLowerCase());
  return REQUIRED_HEADINGS.every((h) => headings.some((x) => x.startsWith(h))) ? text : undefined;
}

/** File paths the tool calls in `messages` read and modified. */
function filesTouched(messages: readonly Message[]): { read: string[]; modified: string[] } {
  const read: string[] = [];
  const modified: string[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const c of m.toolCalls) {
      const p = c.arguments["path"];
      if (typeof p !== "string" || !p) continue;
      if (READ_TOOLS.has(c.name)) read.push(p);
      else if (MODIFY_TOOLS.has(c.name)) modified.push(p);
    }
  }
  return { read, modified };
}

const tagBody = (text: string, tag: string): string | undefined =>
  new RegExp(`<${tag}>\\n?([\\s\\S]*?)\\n?</${tag}>`).exec(text)?.[1];

const listIn = (text: string, tag: string): string[] =>
  (tagBody(text, tag) ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/** The user's own messages kept by an earlier summary, newest first. */
const userMessagesIn = (text: string): string[] =>
  [...(tagBody(text, "user-messages") ?? "").matchAll(/<message>\n?([\s\S]*?)\n?<\/message>/g)].map(
    (m) => m[1]!,
  );

/** Removes the notes bee itself appended to a user message (dropped-messages notices). */
const ownWords = (content: string) =>
  content.replace(/\n\n\[bee: \d+ earlier messages were removed to fit the context window\.\]$/, "");

/**
 * The summary message: the model's summary plus the parts code gets exactly right — the files read and
 * modified (accumulated across compactions) and the user's own messages, newest first, within a budget.
 */
export function buildSummaryMessage(opts: {
  summary: string;
  summarised: readonly Message[];
  userBudgetTokens: number;
}): Message {
  const previous = opts.summarised.filter(isSummaryMessage).map((m) => m.content);
  const files = filesTouched(opts.summarised);
  const modified = unique([...previous.flatMap((p) => listIn(p, "modified-files")), ...files.modified]);
  const read = unique([...previous.flatMap((p) => listIn(p, "read-files")), ...files.read]).filter(
    (f) => !modified.includes(f),
  );

  const fresh = opts.summarised
    .filter((m) => m.role === "user" && !isSummaryMessage(m))
    .map((m) => ownWords(m.content).trim())
    .filter(Boolean)
    .reverse();
  const older = previous.reverse().flatMap(userMessagesIn); // newest summary first
  const kept: string[] = [];
  let used = 0;
  let left = 0;
  for (const text of [...fresh, ...older]) {
    const cut =
      text.length > USER_MESSAGE_MAX_CHARS ? `${text.slice(0, USER_MESSAGE_MAX_CHARS)} …[cut]` : text;
    const t = estimateTextTokens(cut) + 4;
    if (used + t > opts.userBudgetTokens && kept.length > 0) {
      left++;
      continue;
    }
    kept.push(cut);
    used += t;
  }

  const parts = [SUMMARY_HEADER, `<summary>\n${opts.summary.trim()}\n</summary>`];
  if (read.length) parts.push(`<read-files>\n${read.join("\n")}\n</read-files>`);
  if (modified.length) parts.push(`<modified-files>\n${modified.join("\n")}\n</modified-files>`);
  if (kept.length)
    parts.push(
      "<user-messages>\n" +
        kept.map((t) => `<message>\n${t}\n</message>`).join("\n") +
        (left ? `\n(${left} older message${left === 1 ? "" : "s"} not kept)` : "") +
        "\n</user-messages>",
    );
  parts.push("The conversation continues below.");
  return { role: "user", content: parts.join("\n") };
}

/** Clips tool outputs to `max` chars (for a summary request that would not fit otherwise). */
const clipToolOutputs = (messages: readonly Message[], max: number): Message[] =>
  messages.map((m) =>
    m.role === "tool" && m.content.length > max
      ? { ...m, content: `${m.content.slice(0, max)}\n…[clipped: ${m.content.length} chars in all]` }
      : m,
  );

/**
 * The default strategy, cheapest step first, stopping as soon as the history fits:
 *  1. clear old tool outputs (one-line gist each);
 *  2. have the model summarise the old part and keep the recent part verbatim — the summary request reuses
 *     the previous request's prefix, so it is read from the prompt cache;
 *  3. drop the oldest messages, if no summary could be made, or (down to `ceilingTokens` only) if it is still
 *     too big after summarising twice.
 * See docs/ARCHITECTURE.md, "Context management".
 */
export class SummaryCompaction implements CompactionStrategy {
  async compact(input: CompactionInput): Promise<CompactionResult> {
    const { tools, targetTokens } = input;
    const original = input.messages;
    const beforeTokens = estimateConversationTokens(original, tools);
    const warnings: string[] = [];
    const steps = ["clear-tool-output"];
    const done = (messages: readonly Message[], summarized: boolean): CompactionResult => {
      const out = sameMessages(messages, original) ? original : withoutNative(messages);
      return {
        messages: out,
        beforeTokens,
        afterTokens: estimateConversationTokens(out, tools),
        strategy: steps.join(" + "),
        summarized,
        warnings,
      };
    };

    // 1. clear old tool outputs
    const cleared = clearOldToolOutputs(original, windowOf(input));
    if (!input.force && estimateConversationTokens(cleared, tools) <= targetTokens)
      return done(cleared, false);

    // 2. summarise the old part, keeping only as much verbatim as fits next to the summary
    const ceiling = Math.max(targetTokens, input.ceilingTokens ?? targetTokens);
    let result: readonly Message[] = cleared;
    let summarized = false;
    let failure: string | undefined;
    if (input.summarize) {
      const attempt = await this.summarise(input, original, cleared, this.keepFor(input, original));
      if (attempt.messages) {
        result = attempt.messages;
        summarized = true;
        steps.push("summary");
      }
      failure = attempt.failure;
    }

    // 2b. Still too big (a long summary, a big in-flight exchange): fold more of the verbatim part into the
    // summary. Recent messages are never dropped while they can still be summarised.
    if (summarized && estimateConversationTokens(result, tools) > ceiling) {
      const fixed = estimateConversationTokens([], tools);
      const keep = Math.max(0, targetTokens - fixed - estimateMessageTokens(result[0]!));
      const again = await this.summarise(input, result, clearOldToolOutputs(result, windowOf(input)), keep);
      if (again.messages) {
        result = again.messages;
        steps.push("summary");
      }
    }

    // 3. drop messages: the last resort. After a summary only down to the ceiling, since what goes now is
    // not in the summary.
    const drop = dropOldest([...result], tools, summarized ? ceiling : targetTokens);
    if (drop) {
      result = drop.messages;
      steps.push(`drop-oldest(${drop.dropped})`);
    }
    if (failure)
      warnings.push(
        `no summary: ${failure}` + (drop ? `; dropped ${drop.dropped} old messages instead` : ""),
      );
    else if (summarized && drop)
      warnings.push(
        `the conversation did not fit even after summarising; dropped ${drop.dropped} recent messages that the summary does not cover`,
      );
    return done(result, summarized);
  }

  /**
   * How many tokens of recent messages to keep verbatim: at most `keepRecentTokens` (and 25% of the window),
   * and no more than fits within the target next to the tool definitions and the summary message (its
   * code-built part measured exactly, plus room for the model's text). Otherwise the result overshoots the
   * target, and the only way back would be dropping recent messages that the summary does not cover.
   */
  private keepFor(input: CompactionInput, original: readonly Message[]): number {
    const window = input.windowTokens ?? 0;
    const cap = input.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS;
    let keep = window > 0 ? Math.min(cap, Math.floor(window * KEEP_RECENT_WINDOW_SHARE)) : cap;
    const allowance =
      window > 0
        ? Math.min(SUMMARY_ALLOWANCE_TOKENS, Math.floor(window * SUMMARY_ALLOWANCE_WINDOW_SHARE))
        : SUMMARY_ALLOWANCE_TOKENS;
    const fixed = estimateConversationTokens([], input.tools);
    // Twice: a smaller verbatim part moves more user messages into the summary, which grows it a little.
    for (let i = 0; i < 2; i++) {
      const cut = findCutPoint(original, keep);
      const frame = buildSummaryMessage({
        summary: "",
        summarised: original.slice(0, cut),
        userBudgetTokens: userBudget(window),
      });
      const room = Math.max(0, input.targetTokens - fixed - estimateMessageTokens(frame) - allowance);
      if (keep <= room) break;
      keep = room;
    }
    return keep;
  }

  /**
   * Step 2: summarise `original` before the cut that keeps about `keep` tokens verbatim (taken from
   * `cleared`, the same history with old tool outputs cleared). Returns the new history, or why there is
   * none (no failure when there was nothing to do).
   */
  private async summarise(
    input: CompactionInput,
    original: readonly Message[],
    cleared: readonly Message[],
    keep: number,
  ): Promise<{ messages?: Message[]; failure?: string }> {
    const window = input.windowTokens ?? 0;
    let cut = findCutPoint(original, keep);
    if (input.force && cut === 0) {
      // /compact on a short conversation: summarise everything before the latest prompt.
      const lastUser = original.findLastIndex((m) => m.role === "user" && !isSummaryMessage(m));
      cut = Math.max(0, lastUser);
    }
    const old = original.slice(0, cut);
    // Nothing new to summarise: only a previous summary (or nothing) before the cut.
    if (old.every(isSummaryMessage)) return {};

    const update = old.some(isSummaryMessage);
    const instruction = summaryInstruction({ update, focus: input.focus });
    const instructionTokens = estimateTextTokens(instruction) + estimateTextTokens(RETRY_REMINDER) + 8;
    // The same history the last call sent (cache hit); smaller versions only if that does not fit.
    const candidates = [
      old,
      clipToolOutputs(old, SUMMARY_TOOL_OUTPUT_CHARS),
      clipToolOutputs(cleared.slice(0, cut), SUMMARY_TOOL_OUTPUT_CHARS),
    ];
    const request =
      input.requestBudget === undefined
        ? old
        : candidates.find(
            (c) => estimateConversationTokens(c, input.tools) + instructionTokens <= input.requestBudget!,
          );
    if (!request) return { failure: "the conversation is too long to summarise" };

    let summary: string | undefined;
    try {
      const reply = await input.summarize!([...request], instruction);
      summary = parseSummary(reply);
      if (summary === undefined) {
        input.signal?.throwIfAborted();
        summary = parseSummary(await input.summarize!([...request], instruction + RETRY_REMINDER));
      }
    } catch (err) {
      if (input.signal?.aborted) throw err;
      return { failure: `the summary request failed (${(err as Error).message})` };
    }
    if (!summary) return { failure: "the model's reply did not follow the summary template" };
    if (estimateTextTokens(summary) >= estimateConversationTokens(old))
      return { failure: "the model's summary was longer than what it replaces" };

    const message = buildSummaryMessage({
      summary,
      summarised: old,
      userBudgetTokens: userBudget(window),
    });
    return { messages: [message, ...cleared.slice(cut)] };
  }
}

const unique = (xs: string[]) => [...new Set(xs)];

const windowOf = (input: CompactionInput) =>
  input.windowTokens === undefined ? {} : { windowTokens: input.windowTokens };

/** Token budget for the user's own words in a summary message. */
const userBudget = (window: number) =>
  Math.max(500, Math.floor((window || 20_000) * USER_MESSAGES_WINDOW_SHARE));

const sameMessages = (a: readonly Message[], b: readonly Message[]) =>
  a === b || (a.length === b.length && a.every((m, i) => m === b[i]));

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
