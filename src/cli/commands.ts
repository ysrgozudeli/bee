import pc from "picocolors";
import { muted } from "./theme.js";
import { fitToWidth, visibleLength } from "./screen.js";

/** One REPL slash command, as shown in the `/` menu and in /help. */
export interface SlashCommand {
  name: string;
  args?: string;
  description: string;
  aliases?: string[];
  group: "conversation" | "model" | "session";
}

/** Single source of truth for the `/` menu, Tab completion and /help. Order = menu order. */
export const SLASH_COMMANDS: readonly SlashCommand[] = [
  {
    name: "/reset",
    description: "reset the context: forget the conversation, keep settings",
    aliases: ["/new"],
    group: "conversation",
  },
  { name: "/clear", description: "reset the context and clear the screen", group: "conversation" },
  {
    name: "/resume",
    args: "[id]",
    description: "continue an earlier conversation in this folder",
    group: "conversation",
  },
  {
    name: "/compact",
    args: "[focus]",
    description: "summarise the conversation now to free context (focus: what to keep in detail)",
    group: "conversation",
  },
  { name: "/history", args: "[n]", description: "show your recent prompts", group: "conversation" },
  {
    name: "/model",
    args: "[alias|auto|default]",
    description: "pick a model (↑↓), or switch by name (auto = router)",
    group: "model",
  },
  { name: "/models", description: "pick a model from the list (↑↓, enter)", group: "model" },
  {
    name: "/route",
    args: "<prompt>",
    description: "show which model auto routing would pick",
    group: "model",
  },
  {
    name: "/privacy",
    args: "<local-only|cloud-allowed>",
    description: "auto routing: privacy",
    group: "model",
  },
  { name: "/budget", args: "<low|medium|high>", description: "auto routing: cost budget", group: "model" },
  { name: "/latency", args: "<fast|normal>", description: "auto routing: latency", group: "model" },
  {
    name: "/mode",
    args: "[ask|accept-edits|read-only|auto]",
    description: "permission mode: pick one (↑↓), or switch by name (shift+tab cycles)",
    group: "session",
  },
  { name: "/cost", description: "session tokens and spend", group: "session" },
  {
    name: "/context",
    description: "what fills the context window (system prompt, tools, conversation)",
    group: "session",
  },
  {
    name: "/trace",
    description: "open this session's trace in the browser: prompts, model calls, tool calls",
    group: "session",
  },
  { name: "/help", description: "commands and keyboard shortcuts", group: "session" },
  { name: "/exit", description: "quit (or ctrl+d, or ctrl+c twice)", aliases: ["/quit"], group: "session" },
];

const allNames = (c: SlashCommand) => [c.name, ...(c.aliases ?? [])];

/** Canonical command name for what the user typed, e.g. "/new" → "/reset". */
export function resolveCommand(word: string): string | undefined {
  return SLASH_COMMANDS.find((c) => allNames(c).includes(word))?.name;
}

/** Commands whose name or alias starts with `input` (a slash word with no space yet). */
export function matchCommands(input: string): SlashCommand[] {
  if (!input.startsWith("/") || /\s/.test(input)) return [];
  const q = input.toLowerCase();
  return SLASH_COMMANDS.filter((c) => allNames(c).some((n) => n.startsWith(q)));
}

const commonPrefix = (words: string[]): string =>
  words.reduce((p, w) => {
    let i = 0;
    while (i < p.length && i < w.length && p[i] === w[i]) i++;
    return p.slice(0, i);
  });

/**
 * readline completer for Tab. It never returns more than one candidate, so readline completes inline and
 * never prints its own list (the `/` menu already shows the options).
 */
export function completeCommand(line: string): [string[], string] {
  const names = matchCommands(line)
    .flatMap(allNames)
    .filter((n) => n.startsWith(line.toLowerCase()));
  if (names.length === 0) return [[], line];
  const unique = [...new Set(matchCommands(line).map((c) => c.name))];
  if (unique.length === 1) return [[`${unique[0]} `], line];
  const prefix = commonPrefix(names);
  return prefix.length > line.length ? [[prefix], line] : [[], line];
}

/**
 * The lines of the `/` menu: typed part bold, args and description dimmed, never wider than `width`.
 * `selected` (an index into the matches, -1 for none) is marked with `›` and shown in reverse video.
 */
export function renderMenu(input: string, width: number, selected = -1, max = 12): string[] {
  const matches = matchCommands(input);
  const shown = matches.slice(0, max);
  // Sized to the visible entries, and long argument hints (e.g. "<local-only|cloud-allowed>") are cut so
  // the descriptions stay readable on narrow terminals.
  const maxName = Math.min(24, Math.floor(width * 0.4));
  const labels = shown.map((c) => fitToWidth(label(c, input), maxName));
  const nameWidth = Math.max(0, ...labels.map(visibleLength));
  const lines = shown.map((c, i) => {
    const l = labels[i]!;
    const pad = " ".repeat(Math.max(1, nameWidth - visibleLength(l) + 2));
    if (i === selected) {
      // Plain text inside the highlight: nested styles would end the reverse video early.
      const plain = `${l.replace(ANSI_RE, "")}${pad}${c.description}`;
      return pc.bold("› ") + pc.inverse(fitToWidth(plain, width - 3));
    }
    return fitToWidth(`  ${l}${pad}${muted(c.description)}`, width - 1);
  });
  if (matches.length > max) lines.push(muted(`  … ${matches.length - max} more, keep typing`));
  if (input.length > 1 && matches.length === 0) lines.push(muted("  no matching command · /help"));
  return lines;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function label(c: SlashCommand, typed: string): string {
  const shown = allNames(c).find((n) => typed.length > 1 && n.startsWith(typed) && n !== c.name) ?? c.name;
  const hit = typed.length > 0 && shown.startsWith(typed) ? typed.length : 0;
  const name = pc.bold(shown.slice(0, hit)) + shown.slice(hit);
  const alias = c.aliases?.length && shown === c.name ? muted(` ${c.aliases.join(" ")}`) : "";
  return `${name}${c.args ? " " + muted(c.args) : ""}${alias}`;
}

/** Editing keys provided by readline; listed in /help so they are discoverable. */
export const KEYS: readonly [string, string][] = [
  ["↑ / ↓", "previous / next prompt (saved per folder)"],
  ["/ then ↑ / ↓", "pick a command in the menu; enter runs it, tab fills it in, esc hides"],
  ["tab", "complete a /command"],
  ["shift+tab", "cycle the permission mode: ask → accept-edits → read-only (→ auto if started in it)"],
  ["ctrl+a / ctrl+e", "start / end of line"],
  ["ctrl+← / ctrl+→", "back / forward one word (also alt+b / alt+f)"],
  ["ctrl+w / ctrl+backspace", "delete the word before the cursor (also alt+backspace)"],
  ["alt+d", "delete the word after the cursor (ctrl+delete on Linux/Windows)"],
  ["ctrl+u / ctrl+k", "delete to start / end of line"],
  ["ctrl+z / ctrl+6", "undo / redo (on macOS/Linux undo is ctrl+-)"],
  ["ctrl+l", "clear the screen"],
  ["\\ at line end", "continue on the next line"],
  ["ctrl+c", "interrupt a running turn; twice to quit"],
  ["ctrl+d", "quit"],
];

/** /help output, generated from the same table as the menu. */
export function helpText(): string {
  const titles = { conversation: "Conversation", model: "Model & routing", session: "Session" } as const;
  const w = Math.max(...SLASH_COMMANDS.map((c) => visibleLength(label(c, ""))));
  const out: string[] = [];
  for (const g of ["conversation", "model", "session"] as const) {
    out.push(pc.bold(titles[g]));
    for (const c of SLASH_COMMANDS.filter((x) => x.group === g)) {
      const l = label(c, "");
      out.push(`  ${l}${" ".repeat(w - visibleLength(l) + 2)}${muted(c.description)}`);
    }
    out.push("");
  }
  out.push(pc.bold("Keys"));
  const kw = Math.max(...KEYS.map(([k]) => k.length));
  for (const [k, d] of KEYS) out.push(`  ${k.padEnd(kw)}  ${muted(d)}`);
  return out.join("\n");
}
