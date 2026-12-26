import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { AgentEvent } from "../agent/events.js";
import { totalInputTokens, type Message, type ToolCall } from "../llm/types.js";

/** One line of a JSONL trace: an agent event plus the time it was written. */
export type TraceLine = AgentEvent & { ts?: string };

/** Parses a JSONL trace, skipping lines that are not valid JSON (e.g. a line cut off by a crash). */
export function parseTrace(text: string): TraceLine[] {
  const lines: TraceLine[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      const parsed = JSON.parse(raw) as TraceLine;
      if (parsed && typeof parsed.type === "string") lines.push(parsed);
    } catch {
      // a torn last line: ignore it
    }
  }
  return lines;
}

/** The most recently written non-empty `.jsonl` trace in `dir`, or undefined. */
export function latestTrace(dir: string): string | undefined {
  let best: { file: string; mtime: number } | undefined;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(dir, name);
    const stat = statSync(file);
    if (stat.size === 0) continue; // a session that never ran a turn
    if (!best || stat.mtimeMs > best.mtime) best = { file, mtime: stat.mtimeMs };
  }
  return best?.file;
}

/**
 * The trace of session `id` in `dir`: an exact id or a unique prefix (like `bee --resume`). Throws, with a
 * message for the user, when nothing or more than one trace matches.
 */
export function findTrace(dir: string, id: string): string {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
  } catch {
    // no traces yet
  }
  const ids = names.map((n) => n.slice(0, -".jsonl".length));
  const hits = ids.includes(id) ? [id] : ids.filter((n) => n.startsWith(id));
  if (hits.length === 1) return path.join(dir, `${hits[0]}.jsonl`);
  if (hits.length === 0) throw new Error(`no trace for "${id}" in ${dir}`);
  throw new Error(
    `"${id}" matches ${hits.length} traces: ${hits.slice(0, 5).join(", ")}${hits.length > 5 ? ", …" : ""}`,
  );
}

/** Renders `traceFile` to an .html file beside it and returns that path. */
export function traceHtmlFile(traceFile: string): { file: string; html: string } {
  return {
    file: traceFile.replace(/\.jsonl$/, "") + ".html",
    html: renderTraceHtml(parseTrace(readFileSync(traceFile, "utf8")), path.basename(traceFile)),
  };
}

const esc = (s: unknown): string =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

const pre = (text: string) => `<pre>${esc(text)}</pre>`;
const jsonPre = (v: unknown) => pre(JSON.stringify(v, null, 2));
const ms = (n: number) => (n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(1)} s`);
const time = (ts?: string) => (ts ? `<span class="ts">${esc(ts.slice(11, 19))}</span> ` : "");
const badge = (text: string, cls: string) => `<span class="badge ${cls}">${esc(text)}</span>`;
const row = (body: string, cls = "") => `<div class="row ${cls}">${body}</div>`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const details = (summary: string, body: string, open = false) =>
  `<details${open ? " open" : ""}><summary>${summary}</summary><div class="body">${body}</div></details>`;

const firstLine = (s: string) => {
  const line = s.trim().split("\n")[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
};

const toolCalls = (calls: ToolCall[]) =>
  calls
    .map(
      (c) =>
        `<div class="call">${badge(c.name, "tool")} <code class="id">${esc(c.id)}</code>${jsonPre(c.arguments)}</div>`,
    )
    .join("");

function message(m: Message, isNew: boolean): string {
  const tag = isNew ? badge("new", "new") + " " : "";
  switch (m.role) {
    case "system":
      return details(
        `${badge("system", "system")} system prompt · ${m.content.length} chars`,
        pre(m.content),
      );
    case "user":
      return details(`${badge("user", "user")} ${tag}${esc(firstLine(m.content))}`, pre(m.content), isNew);
    case "assistant": {
      const names = m.toolCalls.map((c) => c.name).join(", ");
      const head = firstLine(m.content) || (names ? `→ ${names}` : "(empty)");
      return details(
        `${badge("assistant", "assistant")} ${tag}${esc(head)}`,
        (m.content ? pre(m.content) : "") + toolCalls(m.toolCalls),
        isNew,
      );
    }
    case "tool":
      return details(
        `${badge("tool result", m.isError ? "error" : "result")} ${tag}${esc(m.toolName)} · ${m.content.length} chars`,
        pre(m.content),
      );
  }
}

/**
 * Renders a trace as one self-contained HTML page (no scripts, no network): one card per user turn, with
 * every model call (exact request, full response), tool call and warning in order. Each request repeats the
 * whole conversation, so messages the previous request already carried are folded away and new ones marked.
 */
export function renderTraceHtml(lines: TraceLine[], title = "bee trace"): string {
  const out: string[] = [];
  let turns = 0;
  let inTurn = false;
  let prevMessages = 0;
  let calls = 0;
  let inTok = 0;
  let outTok = 0;
  let cost = 0;

  const startTurn = (prompt: string, ts?: string) => {
    if (inTurn) out.push("</section>");
    turns++;
    inTurn = true;
    out.push(`<section class="turn"><h2>${time(ts)}Turn ${turns}</h2>${pre(prompt)}`);
  };

  for (const e of lines) {
    if (!inTurn && e.type !== "turn_start") startTurn("(the trace starts in the middle of a turn)");
    switch (e.type) {
      case "turn_start":
        startTurn(e.prompt, e.ts);
        break;
      case "route": {
        const s = e.selection;
        const extra = [s.reason, s.effort && `effort ${s.effort}`].filter(Boolean).join(" · ");
        out.push(row(`${time(e.ts)}${badge("model", "route")} <b>${esc(s.model.name)}</b> ${esc(extra)}`));
        break;
      }
      case "model_request": {
        calls++;
        let body = `<p class="muted">Request not recorded (trace written by an older bee).</p>`;
        if (e.request) {
          const msgs = e.request.messages;
          // Compaction can shrink the history; then every message counts as new.
          const firstNew = msgs.length >= prevMessages ? prevMessages : 0;
          prevMessages = msgs.length;
          const indexed = msgs.map((m, i) => ({ m, i }));
          const system = indexed.filter(({ m }) => m.role === "system");
          const earlier = indexed.filter(({ m, i }) => m.role !== "system" && i < firstNew);
          const fresh = indexed.filter(({ m, i }) => m.role !== "system" && i >= firstNew);
          const { messages: _m, tools, ...params } = e.request;
          body =
            system.map(({ m }) => message(m, false)).join("") +
            (earlier.length
              ? details(
                  plural(earlier.length, "earlier message"),
                  earlier.map(({ m }) => message(m, false)).join(""),
                )
              : "") +
            fresh.map(({ m }) => message(m, true)).join("") +
            details(
              `${plural(tools.length, "tool")} offered: ${esc(tools.map((t) => t.name).join(", ") || "none")}`,
              tools
                .map((t) =>
                  details(
                    `${badge(t.name, "tool")} ${esc(firstLine(t.description))}`,
                    pre(t.description) + jsonPre(t.parameters),
                  ),
                )
                .join(""),
            ) +
            details("parameters", jsonPre(params));
        }
        out.push(
          details(
            `${time(e.ts)}${badge(e.purpose === "compaction" ? "summary request" : `model call ${e.iteration}`, "request")} ${esc(e.model)} · ~${e.estimatedTokens} tokens`,
            body,
          ),
        );
        break;
      }
      case "model_response": {
        inTok += totalInputTokens(e.usage);
        outTok += e.usage.outputTokens;
        cost += e.costUsd;
        const r = e.response;
        const names = r?.message.toolCalls.map((c) => c.name).join(", ");
        const what = !r ? "" : names ? `wants to call: ${names}` : "answers";
        const body = r
          ? (r.reasoning ? details("reasoning", pre(r.reasoning), true) : "") +
            (r.message.content ? pre(r.message.content) : "") +
            toolCalls(r.message.toolCalls)
          : `<p class="muted">Response not recorded (trace written by an older bee).</p>`;
        const stats = `${totalInputTokens(e.usage)} in${e.usage.cacheReadTokens ? ` (${e.usage.cacheReadTokens} cached)` : ""} / ${e.usage.outputTokens} out · ${ms(e.durationMs)} · ${esc(e.finishReason)}${e.costUsd ? ` · $${e.costUsd.toFixed(4)}` : ""}`;
        out.push(
          details(`${time(e.ts)}${badge("response", "response")} ${esc(what)} · ${stats}`, body, true),
        );
        break;
      }
      case "tool_start":
        out.push(row(`${time(e.ts)}${badge("run", "tool")} ${esc(e.summary)}`));
        break;
      case "tool_end": {
        const err = e.result.isError === true;
        out.push(
          details(
            `${time(e.ts)}${badge(err ? "tool error" : "tool output", err ? "error" : "result")} ${esc(e.call.name)} · ${ms(e.durationMs)} · ${e.result.output.length} chars`,
            jsonPre(e.call.arguments) + pre(e.result.output),
          ),
        );
        break;
      }
      case "tool_denied":
        out.push(row(`${time(e.ts)}${badge("denied", "error")} ${esc(e.call.name)}: ${esc(e.reason)}`));
        break;
      case "reroute":
        out.push(
          row(`${time(e.ts)}${badge("reroute", "warn")} ${esc(e.from)} → ${esc(e.to)}: ${esc(e.reason)}`),
        );
        break;
      case "retry":
        out.push(
          row(
            `${time(e.ts)}${badge("retry", "warn")} ${esc(e.provider)} attempt ${e.attempt} in ${ms(e.delayMs)}: ${esc(e.error)}`,
          ),
        );
        break;
      case "compaction":
        out.push(
          row(
            `${time(e.ts)}${badge(e.summarized ? "compaction · summarised" : "compaction", "warn")} ${e.beforeTokens} → ${e.afterTokens} tokens (${esc(e.strategy)})`,
          ),
        );
        break;
      case "cache_break": {
        const why =
          e.cause === "server"
            ? `prefix unchanged: the server dropped it after ${ms(e.idleMs)}`
            : e.cause === "history"
              ? `bee changed message ${(e.messageIndex ?? 0) + 1}${e.role ? ` (${esc(e.role)})` : ""}`
              : `bee changed the ${e.cause === "tools" ? "tool list" : "system prompt"}`;
        out.push(
          row(
            `${time(e.ts)}${badge("cache miss", e.cause === "server" ? "warn" : "error")} ${e.droppedTokens} fewer cached tokens · ${why}`,
          ),
        );
        break;
      }
      case "warning":
        out.push(row(`${time(e.ts)}${badge("warning", "warn")} ${esc(e.message)}`));
        break;
      case "error":
        out.push(row(`${time(e.ts)}${badge("error", "error")} ${esc(e.message)}`));
        break;
      case "reasoning":
      case "assistant_text":
        break; // shown inside the model response
      case "turn_end":
        out.push(
          row(
            `${time(e.ts)}${badge(e.stopReason, e.stopReason === "done" ? "result" : "error")} ${plural(e.iterations, "model call")} · ${totalInputTokens(e.usage)} in / ${e.usage.outputTokens} out${e.costUsd ? ` · $${e.costUsd.toFixed(4)}` : ""}`,
            "end",
          ),
        );
        break;
    }
  }
  if (inTurn) out.push("</section>");

  const summary = `${plural(turns, "turn")} · ${plural(calls, "model call")} · ${inTok} in / ${outTok} out tokens${cost ? ` · $${cost.toFixed(4)}` : ""}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#fafaf7;--card:#fff;--fg:#1d1d1b;--muted:#77756f;--line:#e4e2dc;--code:#f3f2ee}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--card:#1f1f1c;--fg:#e8e6e0;--muted:#9a978f;--line:#33322e;--code:#262623}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,sans-serif}
main{max-width:1000px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:18px;margin:0 0 4px}h2{font-size:15px;margin:0 0 8px}
.muted,.ts{color:var(--muted)}.ts{font:12px ui-monospace,monospace}
.turn{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:16px 0}
pre{background:var(--code);border-radius:6px;padding:8px 10px;margin:6px 0;white-space:pre-wrap;word-break:break-word;font:12.5px/1.45 ui-monospace,monospace;max-height:480px;overflow:auto}
details{margin:4px 0}summary{cursor:pointer;padding:3px 0}
.body{border-left:2px solid var(--line);margin-left:6px;padding-left:12px}
.row{padding:3px 0}.end{margin-top:6px;border-top:1px solid var(--line);padding-top:8px}
.badge{display:inline-block;font:600 11px/1.6 ui-monospace,monospace;padding:0 6px;border-radius:4px;background:var(--code);border:1px solid var(--line)}
.request{color:#3b6fd4}.response,.assistant{color:#7a4fd0}.tool{color:#b26b00}.result,.new{color:#2f8a4b}
.error{color:#d03b3b}.warn{color:#b8860b}.user{color:#2b7fa8}.system,.route{color:var(--muted)}
.call{margin:6px 0}code.id{color:var(--muted);font-size:11px}
</style></head><body><main>
<h1>${esc(title)}</h1><div class="muted">${summary}</div>
${out.join("\n")}
</main></body></html>
`;
}
