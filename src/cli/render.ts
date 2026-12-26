import os from "node:os";
import pc from "picocolors";
import type { AgentEvent } from "../agent/events.js";
import type { ModelSelection } from "../agent/model-selector.js";
import { PERMISSION_MODES, type PermissionMode } from "../permissions/policy.js";
import { cacheHitRate, totalInputTokens, type Usage } from "../llm/types.js";
import type { RoutingDecision } from "../routing/types.js";
import { isSummaryMessage } from "../agent/context.js";
import { isCompactMarker, type TranscriptEntry } from "../session-store.js";
import { Screen, fitToWidth, visibleLength } from "./screen.js";
import { accent, beeMark, muted } from "./theme.js";

type Out = (s?: string) => void;
const stdoutLine: Out = (s = "") => process.stdout.write(s + "\n");

const fmtTokens = (n: number) => (n >= 1000 ? `${trimZero((n / 1000).toFixed(1))}k` : String(n));
const trimZero = (s: string) => s.replace(/\.0$/, "");
const fmtCost = (usd: number) =>
  usd === 0 ? "$0" : usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(3)}`;
const fmtSecs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const fmtDuration = (ms: number) => (ms < 1000 ? `${ms}ms` : fmtSecs(ms));
const firstLine = (s: string, max = 140) => {
  const line = s.split("\n").find((l) => l.trim()) ?? "";
  return line.length > max ? line.slice(0, max) + "…" : line;
};

/** "~/STARTUP/bee" style path, like a shell prompt shows it. */
export function shortPath(p: string, home = os.homedir()): string {
  const norm = (s: string) => s.replace(/\\/g, "/");
  const np = norm(p);
  const nh = norm(home).replace(/\/$/, "");
  if (nh && (np === nh || np.toLowerCase().startsWith(nh.toLowerCase() + "/")))
    return "~" + np.slice(nh.length);
  return np;
}

export function describeTask(d: RoutingDecision): string {
  const t = d.task;
  return [
    t.complexity,
    t.capabilities.join("+"),
    `ctx ~${fmtTokens(t.contextTokens)} now/~${fmtTokens(t.expectedContextTokens)} expected`,
    t.latency,
    t.privacy,
    `budget ${t.budget}`,
  ].join(" · ");
}

/** `claude-sonnet` for a fixed model, `auto→qwen3-4b` when the router picked it. */
export function selectionLabel(sel: ModelSelection): string {
  const name = pc.bold(sel.model.name);
  return sel.selected === sel.model.name ? name : `${muted(`${sel.selected}→`)}${name}`;
}

/** What `bee route` / `/route` print: the routing table, or one line for a fixed model. */
export function printSelection(sel: ModelSelection, out: Out = stdoutLine): void {
  if (sel.decision) printRoutingTable(sel.decision, Infinity, out);
  else
    out(
      `${pc.bold("Model: ")}${sel.model.name} ${muted(`(fixed; no routing. Use --model auto to see how the router would pick)`)}`,
    );
}

/** Prints the full routing table: what `bee route` shows, and what --verbose shows per turn. */
export function printRoutingTable(d: RoutingDecision, limit = Infinity, out: Out = stdoutLine): void {
  out(pc.bold("Task profile: ") + describeTask(d));
  for (const s of d.task.signals) out(muted(`  · ${s}`));
  if (d.continuity) {
    const c = d.continuity;
    out(muted(`  · ${c.kept ? `kept ${c.previous}` : `switched from ${c.previous}`}: ${c.reason}`));
  }
  out();
  for (const e of d.evaluations.slice(0, limit)) {
    const mark = e.model === d.chosen ? pc.bold("✔") : e.eligible ? "•" : muted("✘");
    const score = e.eligible ? e.score.toFixed(1).padStart(6) : "     -";
    out(
      `${mark} ${e.model.name.padEnd(20)} ${score}  ${muted(`${e.model.locality}, ${fmtTokens(e.model.contextWindow)} ctx`)}`,
    );
    for (const r of e.reasons) out(muted(`      ${r}`));
  }
  for (const w of d.warnings) out(pc.yellow(`! ${w}`));
}

// ---- REPL chrome ------------------------------------------------------------------------------------------

/** Rounded box, sized to its content but never wider than the terminal. */
export function box(lines: string[], width: number): string {
  const inner = Math.min(width - 4, Math.max(...lines.map(visibleLength)));
  const row = (l: string) => {
    const fitted = fitToWidth(l, inner);
    return `${muted("│")} ${fitted}${" ".repeat(Math.max(0, inner - visibleLength(fitted)))} ${muted("│")}`;
  };
  return [muted(`╭${"─".repeat(inner + 2)}╮`), ...lines.map(row), muted(`╰${"─".repeat(inner + 2)}╯`)].join(
    "\n",
  );
}

/** Three hexagon cells, drawn beside the welcome text. */
export const HONEYCOMB = [" __    __", "/  \\__/  \\", "\\__/  \\__/", "   \\__/"];

/** Puts `art` to the right of `lines`, or leaves the lines alone when both don't fit in `maxWidth`. */
function besideArt(lines: string[], art: string[], maxWidth: number): string[] {
  const textWidth = Math.max(...lines.map(visibleLength));
  const artWidth = Math.max(...art.map((a) => a.length));
  const gap = 4;
  if (textWidth + gap + artWidth > maxWidth) return lines;
  const rows = Math.max(lines.length, art.length);
  return Array.from({ length: rows }, (_, i) => {
    const text = lines[i] ?? "";
    const pad = " ".repeat(textWidth - visibleLength(text) + gap);
    return art[i] ? `${text}${pad}${accent(art[i])}` : text;
  });
}

export function banner(info: {
  version: string;
  workspace: string;
  model: string;
  /** Only shown when the model is "auto". */
  routing?: { privacy: string; budget: string; latency: string };
  width: number;
}): string {
  const r = info.routing;
  const lines = [
    `${beeMark()} ${pc.bold(accent("bee"))} ${muted(`v${info.version}`)}  ${muted("· coding agent")}`,
    "",
    `${muted("workspace")}  ${pc.blue(shortPath(info.workspace))}`,
    `${muted("model")}      ${pc.cyan(info.model)}`,
    ...(r
      ? [
          `${muted("routing")}    privacy ${pc.cyan(r.privacy)} · budget ${pc.cyan(r.budget)} · latency ${pc.cyan(r.latency)}`,
        ]
      : []),
  ];
  return (
    box(besideArt(lines, HONEYCOMB, info.width - 4), info.width) +
    "\n" +
    muted("  / commands · ↑↓ history · tab completes · ctrl+c interrupts · ctrl+d quits")
  );
}

/**
 * First line of the two-line prompt, shell style: `╭─ bee@claude-sonnet ~/STARTUP/bee · ctx 12.3k`.
 * With "auto" selected, shows the model that answered last: `bee@auto→qwen3-4b`.
 */
export function promptHeader(
  selected: string,
  workspace: string,
  contextTokens = 0,
  lastModel?: string,
): string {
  const model = selected === "auto" && lastModel ? `auto→${lastModel}` : selected;
  return (
    muted("╭─ ") +
    pc.bold("bee") +
    muted("@") +
    model +
    " " +
    muted(shortPath(workspace)) +
    (contextTokens > 0 ? muted(` · ctx ${fmtTokens(contextTokens)}`) : "")
  );
}

/** Erase the screen and scrollback, cursor home (what `clear` does on Linux). */
export const CLEAR_SCREEN = "\x1b[2J\x1b[3J\x1b[H";

export function resetNotice(messages: number, freedTokens: number): string {
  if (messages === 0) return muted("  context is already empty");
  return (
    `${muted("✔")} context reset ` +
    muted(
      `· dropped ${messages} message${messages === 1 ? "" : "s"} (~${fmtTokens(freedTokens)} tokens) · settings kept`,
    )
  );
}
/** "just now", "5m ago", "3h ago", "2d ago", or the date for anything older than a month. */
export function timeAgo(then: Date, now = new Date()): string {
  const s = Math.max(0, (now.getTime() - then.getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 30 * 86_400) return `${Math.floor(s / 86_400)}d ago`;
  return then.toISOString().slice(0, 10);
}

/** One row of the /resume picker: the first prompt as the title, then age and size. */
export function sessionChoice(
  s: { id: string; title: string; updatedAt: Date; messageCount: number },
  opts: { current?: boolean; now?: Date; titleWidth?: number } = {},
): { value: string; label: string; detail: string; current: boolean } {
  const max = opts.titleWidth ?? 50;
  const label = s.title.length > max ? s.title.slice(0, max - 1) + "…" : s.title;
  return {
    value: s.id,
    label,
    detail: `${timeAgo(s.updatedAt, opts.now)} · ${s.messageCount} message${s.messageCount === 1 ? "" : "s"}`,
    current: opts.current === true,
  };
}

/**
 * A resumed conversation, shown before the prompt: each prompt and the answer it got, tool steps
 * collapsed to a count, and a line where the conversation was compacted. Only the last `maxExchanges` are
 * shown, with a note about the rest.
 */
export function transcriptReplay(entries: readonly TranscriptEntry[], maxExchanges = 10): string {
  type Exchange = { prompt: string; answer: string; tools: number };
  const items: (Exchange | { marker: string })[] = [];
  let cur: Exchange | undefined;
  for (const m of entries) {
    if (isCompactMarker(m)) {
      items.push({
        marker: `compacted here: ${fmtTokens(m.beforeTokens)} → ${fmtTokens(m.afterTokens)} tokens`,
      });
      cur = undefined;
    } else if (isSummaryMessage(m)) {
      items.push({ marker: "earlier conversation summarised" });
      cur = undefined;
    } else if (m.role === "user") {
      cur = { prompt: m.content, answer: "", tools: 0 };
      items.push(cur);
    } else if (cur && m.role === "assistant") {
      cur.tools += m.toolCalls.length;
      if (m.content.trim()) cur.answer = m.content.trim();
    }
  }
  const exchanges = items.filter((i): i is Exchange => "prompt" in i);
  const hidden = Math.max(0, exchanges.length - maxExchanges);
  const start = hidden === 0 ? 0 : items.indexOf(exchanges[hidden]!);
  const out: string[] = [];
  if (hidden) out.push(muted(`  … ${hidden} earlier exchange(s) not shown`));
  for (const e of items.slice(start)) {
    if ("marker" in e) {
      out.push("", muted(`  ── ${e.marker} ──`));
      continue;
    }
    out.push("", `${pc.bold("❯")} ${e.prompt.replace(/\n/g, muted(" ↵ "))}`);
    if (e.tools) out.push(muted(`  ┊ ${e.tools} tool call${e.tools === 1 ? "" : "s"}`));
    if (e.answer) out.push(styleMarkdown(e.answer));
  }
  return out.join("\n");
}

/**
 * Second line of the prompt. A function, so it picks up the accent chosen in config. A permission mode
 * other than the default "ask" is shown in it, so it is in view while typing and changes in place on
 * Shift+Tab: `╰─ read-only ❯ `.
 */
export const prompt = (mode: PermissionMode = "ask"): string =>
  muted("╰─") + (mode === "ask" ? "" : ` ${MODE_COLOR[mode](mode)} `) + pc.bold("❯ ");
const MODE_COLOR: Record<Exclude<PermissionMode, "ask">, (s: string) => string> = {
  "accept-edits": pc.magenta,
  "read-only": pc.cyan,
  auto: pc.yellow,
};

/** The line printed after a mode switch. */
export function modeNotice(mode: PermissionMode): string {
  const d = PERMISSION_MODES.find((m) => m.mode === mode)?.description ?? "";
  return `mode: ${pc.bold(mode)}  ${muted(d)}`;
}
export const CONTINUATION = muted("  ┆ ");

/** A dim horizontal rule with an optional caption, filling the terminal width. */
export function rule(caption: string, width: number): string {
  const text = caption ? `── ${caption} ` : "";
  return muted(fitToWidth(text + "─".repeat(Math.max(0, width - 1 - text.length)), width - 1));
}

/** "12k→340 tok", plus the prompt-cache hit rate when the provider reported one: "12k→340 tok · cache 92%". */
export function fmtUsage(u: Usage): string {
  const rate = cacheHitRate(u);
  const base = `${fmtTokens(totalInputTokens(u))}→${fmtTokens(u.outputTokens)} tok`;
  return rate === undefined ? base : `${base} · cache ${Math.round(rate * 100)}%`;
}

type CacheBreakEvent = Extract<AgentEvent, { type: "cache_break" }>;

const fmtIdle = (ms: number) =>
  ms >= 3_600_000 ? `${Math.floor(ms / 3_600_000)}h` : `${Math.floor(ms / 60_000)}m`;

/** Short cause: "server, 7m idle", "bee: message 7", "bee: tools", "bee: system prompt". */
function breakCause(e: CacheBreakEvent): string {
  switch (e.cause) {
    case "server":
      return e.idleMs >= 60_000 ? `server, ${fmtIdle(e.idleMs)} idle` : "server";
    case "tools":
      return "bee: tools";
    case "system":
      return "bee: system prompt";
    case "history":
      return `bee: message ${(e.messageIndex ?? 0) + 1}`;
  }
}

/**
 * The turn footer's note on prompt-cache breaks: "missed 18k (server, 7m idle)", or with several
 * "missed 2× 31k (bee: message 7)" naming the largest. A server eviction is muted (information); a bee-side
 * change is yellow (a bug unless it was a compaction). Empty without breaks.
 */
export function cacheBreakNote(breaks: readonly CacheBreakEvent[]): string {
  if (breaks.length === 0) return "";
  const total = breaks.reduce((n, b) => n + b.droppedTokens, 0);
  const largest = breaks.reduce((a, b) => (b.droppedTokens > a.droppedTokens ? b : a));
  const count = breaks.length > 1 ? `${breaks.length}× ` : "";
  const text = `missed ${count}${fmtTokens(total)} (${breakCause(largest)})`;
  return largest.cause === "server" ? muted(text) : pc.yellow(text);
}

/** The --verbose line under the step: "⚠ prompt cache missed: 18.2k tokens re-read (server evicted it, 7m idle)". */
export function cacheBreakDetail(e: CacheBreakEvent): string {
  const why =
    e.cause === "server"
      ? `server evicted it${e.idleMs >= 60_000 ? `, ${fmtIdle(e.idleMs)} idle` : ""}`
      : e.cause === "history"
        ? `bee changed message ${(e.messageIndex ?? 0) + 1}${e.role ? `, ${e.role}` : ""}`
        : `bee changed the ${e.cause === "tools" ? "tool list" : "system prompt"}`;
  const text = `  ⚠ prompt cache missed: ${fmtTokens(e.droppedTokens)} tokens re-read (${why})`;
  return e.cause === "server" ? muted(text) : pc.yellow(text);
}

/**
 * The `/context` view, like Claude Code's: a stacked bar of what fills the model's context window
 * (system prompt, tool definitions, conversation), with counts and the compaction point. Pure, so tests
 * can check the numbers; `width` keeps every line on one row.
 */
export function contextView(
  b: {
    model: string;
    contextWindow: number;
    systemTokens: number;
    toolTokens: number;
    historyTokens: number;
    totalTokens: number;
    compactTarget: number;
    compactAt: number;
    calibrated?: boolean;
    maxOutputTokens: number;
    toolCount: number;
    messageCount: number;
  },
  width: number,
): string {
  const out: string[] = [
    pc.bold("context") +
      muted(
        `  ·  ${b.model}${b.contextWindow > 0 ? ` · ${fmtTokens(b.contextWindow)} window` : ""} · ~${fmtTokens(b.totalTokens)} used`,
      ),
  ];
  const barWidth = Math.max(10, Math.min(40, width - 30));
  if (b.contextWindow > 0) {
    const used = Math.min(1, b.totalTokens / b.contextWindow);
    const filled = Math.round(used * barWidth);
    const seg = (tokens: number) => Math.round((tokens / Math.max(1, b.totalTokens)) * filled);
    const sys = seg(b.systemTokens);
    const tool = seg(b.toolTokens);
    const hist = filled - sys - tool;
    const bar =
      accent("█".repeat(sys)) +
      pc.cyan("█".repeat(tool)) +
      pc.blue("█".repeat(hist)) +
      muted("░".repeat(barWidth - filled));
    const pct = Math.round(used * 100);
    out.push(`  ${bar} ${pct}%`);
    out.push(
      `  ${accent("█")} system prompt ${fmtTokens(b.systemTokens)}` +
        `  ${pc.cyan("█")} tools (${b.toolCount}) ${fmtTokens(b.toolTokens)}` +
        `  ${pc.blue("█")} conversation ${fmtTokens(b.historyTokens)} (${b.messageCount} messages)`,
    );
    if (b.compactTarget > 0) {
      const mark = Math.min(barWidth - 1, Math.round((b.compactTarget / b.contextWindow) * barWidth));
      out.push(
        muted(
          `  ${" ".repeat(mark)}▼ compacts at ~${fmtTokens(b.compactTarget)} (${Math.round(b.compactAt * 100)}% of window)`,
        ),
      );
    }
  } else {
    out.push(
      `  ${accent("█")} system prompt ${fmtTokens(b.systemTokens)}` +
        `  ${pc.cyan("█")} tools (${b.toolCount}) ${fmtTokens(b.toolTokens)}` +
        `  ${pc.blue("█")} conversation ${fmtTokens(b.historyTokens)} (${b.messageCount} messages)`,
    );
    out.push(muted("  no model selected; no window to fill"));
  }
  out.push(
    muted(
      b.calibrated
        ? "  estimates calibrated by the model's real token counts · /reset frees the context"
        : "  estimates (~3.5 chars/token) · /reset frees the context",
    ),
  );
  return out.map((l) => fitToWidth(l, width - 1)).join("\n");
}

// ---- light markdown -------------------------------------------------------------------------------------

/** Just enough markdown styling for terminal answers: headings, fences, bold, inline code, bullets. */
export function styleMarkdown(text: string): string {
  let inFence = false;
  return text
    .split("\n")
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return muted(line);
      }
      if (inFence) return line;
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) return pc.bold(h[2]!);
      return line
        .replace(/^(\s*)[-*] /, (_, sp: string) => `${sp}${muted("•")} `)
        .replace(/\*\*([^*]+)\*\*/g, (_, b: string) => pc.bold(b))
        .replace(/`([^`]+)`/g, (_, c: string) => pc.bold(c));
    })
    .join("\n");
}

// ---- event renderer -------------------------------------------------------------------------------------

/** Terminal UI as an event listener. The agent never prints; this decides what the user sees. */
export function createRenderer(opts: { verbose: boolean; screen?: Screen }) {
  const screen = opts.screen ?? new Screen();
  const out: Out = (s = "") => screen.print(s);
  let turnStarted = 0;
  let model = "";
  const running = new Map<string, string>();
  let cacheBreaks: CacheBreakEvent[] = [];

  return (e: AgentEvent): void => {
    switch (e.type) {
      case "turn_start":
        turnStarted = Date.now();
        cacheBreaks = [];
        out();
        if (e.model) model = e.model;
        screen.status(e.model ? `thinking ${muted("·")} ${e.model}` : "routing");
        break;
      case "route": {
        const sel = e.selection;
        model = sel.model.name;
        const detail = sel.decision ? `  ${muted(describeTask(sel.decision))}` : "";
        out(`${muted("◆")} ${selectionLabel(sel)}${detail}`);
        if (sel.reason) out(pc.yellow(`↪ ${sel.reason}`));
        if (opts.verbose && sel.decision) printRoutingTable(sel.decision, 4, out);
        screen.status(`thinking ${muted("·")} ${model}`);
        break;
      }
      case "reroute":
        model = e.to;
        out(pc.yellow(`↪ ${e.from} → ${e.to}: ${firstLine(e.reason)}`));
        screen.status(`thinking ${muted("·")} ${model}`);
        break;
      case "model_request":
        model = e.model;
        if (opts.verbose)
          out(
            muted(
              `  ┊ ${e.model} ${e.purpose === "compaction" ? "summary" : `#${e.iteration}`} (~${fmtTokens(e.estimatedTokens)} tokens in)`,
            ),
          );
        screen.status(`${e.purpose === "compaction" ? "compacting" : "thinking"} ${muted("·")} ${model}`);
        break;
      case "model_response":
        out(
          muted(`  ┊ ${e.model} · ${fmtUsage(e.usage)} · ${fmtSecs(e.durationMs)} · ${fmtCost(e.costUsd)}`),
        );
        break;
      case "cache_break":
        cacheBreaks.push(e);
        if (opts.verbose) out(cacheBreakDetail(e));
        break;
      case "reasoning":
        if (opts.verbose) out(muted(pc.italic(`  ┊ thinking: ${firstLine(e.text, 300)}`)));
        break;
      case "assistant_text":
        if (!e.final)
          out(
            styleMarkdown(e.text.trim())
              .split("\n")
              .map((l) => `  ${l}`)
              .join("\n"),
          );
        break;
      case "tool_start":
        // The line is printed once the tool finishes, with its outcome; meanwhile the status line shows it.
        running.set(e.call.id, e.summary);
        screen.status(`running ${muted("·")} ${e.summary}`);
        break;
      case "tool_end": {
        const summary = running.get(e.call.id) ?? e.call.name;
        running.delete(e.call.id);
        const took = muted(fmtDuration(e.durationMs));
        if (e.result.isError) {
          out(`  ${pc.red("✘")} ${summary}  ${took}`);
          out(pc.red(`    └ ${firstLine(e.result.output)}`));
        } else {
          out(`  ${muted("✔")} ${summary}  ${took}`);
          if (opts.verbose) out(muted(`    └ ${firstLine(e.result.output)}`));
        }
        screen.status(`thinking ${muted("·")} ${model}`);
        break;
      }
      case "tool_denied":
        out(`  ${pc.yellow("⊘")} ${e.call.name} ${muted("denied:")} ${e.reason}`);
        break;
      case "compaction":
        out(
          pc.yellow(
            `  ⇣ context ${e.summarized ? "summarised" : "compacted"} for ${e.model}: ${fmtTokens(e.beforeTokens)} → ${fmtTokens(e.afterTokens)} tokens (${e.strategy})`,
          ),
        );
        break;
      case "retry":
        out(pc.yellow(`  ⟳ ${e.provider} retry ${e.attempt} in ${e.delayMs}ms: ${firstLine(e.error)}`));
        screen.status(`retrying ${muted("·")} ${e.provider}`);
        break;
      case "warning":
        out(pc.yellow(`! ${e.message}`));
        break;
      case "error":
        out(pc.red(`✘ ${e.message}`));
        break;
      case "turn_end": {
        screen.stop();
        if (e.stopReason !== "error" && e.text.trim()) out("\n" + styleMarkdown(e.text.trim()) + "\n");
        const mark = e.stopReason === "done" ? muted("✔") : pc.yellow("●");
        const stats = [
          e.stopReason,
          `${e.iterations} step${e.iterations === 1 ? "" : "s"}`,
          fmtUsage(e.usage) + (cacheBreaks.length ? ` · ${cacheBreakNote(cacheBreaks)}` : ""),
          fmtCost(e.costUsd),
          fmtSecs(Date.now() - turnStarted),
        ].join(" · ");
        out(`${mark} ${rule(stats, screen.width - 2)}`);
        break;
      }
    }
  };
}
