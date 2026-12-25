#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { Command, Option } from "commander";
import pc from "picocolors";
import type { RunOptions } from "../agent/agent.js";
import { AUTO } from "../agent/model-selector.js";
import { instructionFiles } from "../agent/system-prompt.js";
import { saveUserModel, userConfigDir } from "../config/load.js";
import { importFromPi } from "../config/pi-import.js";
import { nextMode, PERMISSION_MODES, type PermissionMode } from "../permissions/policy.js";
import { blendedCost } from "../routing/router.js";
import {
  BUDGETS,
  CAPABILITIES,
  COMPLEXITIES,
  LATENCIES,
  PRIVACY_LEVELS,
  type Capability,
  type TaskProfile,
} from "../routing/types.js";
import { createSession, type Session, type SessionOptions } from "../session.js";
import { projectDir, SessionStore, type SavedSession } from "../session-store.js";
import { cacheHitRate, totalInputTokens, type Usage } from "../llm/types.js";
import { completeCommand, helpText, matchCommands, resolveCommand } from "./commands.js";
import { PromptHistory } from "./history.js";
import { TerminalPrompter } from "./prompter.js";
import {
  banner,
  CLEAR_SCREEN,
  CONTINUATION,
  contextView,
  createRenderer,
  printSelection,
  modeNotice,
  prompt,
  sessionChoice,
  transcriptReplay,
  promptHeader,
  shortPath,
  resetNotice,
} from "./render.js";
import { restoreCursorOnExit, Screen } from "./screen.js";
import { pick, type PickItem } from "./picker.js";
import { SlashMenu } from "./slash-menu.js";
import { installTextColor, muted, setAccent } from "./theme.js";
import { findTrace, latestTrace, traceHtmlFile } from "../telemetry/trace-view.js";

/** From package.json (src/cli and dist/cli are both two levels below it), so a release bumps one place. */
const VERSION = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
).version;

interface CommonFlags {
  cwd?: string;
  config?: string;
  trustProject?: boolean;
  model?: string;
  complexity?: TaskProfile["complexity"];
  capability?: string;
  latency?: TaskProfile["latency"];
  privacy?: TaskProfile["privacy"];
  cloud?: boolean;
  budget?: TaskProfile["budget"];
  mode?: PermissionMode;
  yes?: boolean;
  verbose?: boolean;
}

const withCommon = (cmd: Command) =>
  cmd
    .option("-C, --cwd <dir>", "workspace directory (default: current directory)")
    .option("--config <file>", "user config file (default: ~/.bee/config.json)")
    .option(
      "--trust-project",
      "allow .bee/config.json in the workspace to set providers, MCP servers, plugins, permissions",
    )
    .option("-m, --model <alias>", 'model to use, or "auto" to let the router pick per turn')
    .addOption(
      new Option("--complexity <level>", "auto routing: force task complexity").choices(COMPLEXITIES),
    )
    .option(
      "--capability <list>",
      `auto routing: force capabilities (comma-separated: ${CAPABILITIES.join(", ")})`,
    )
    .addOption(new Option("--latency <level>", "auto routing: latency requirement").choices(LATENCIES))
    .addOption(new Option("--privacy <level>", "auto routing: privacy requirement").choices(PRIVACY_LEVELS))
    .option("--cloud", "auto routing: shortcut for --privacy cloud-allowed")
    .addOption(new Option("--budget <level>", "auto routing: cost budget").choices(BUDGETS))
    .addOption(
      new Option("--mode <mode>", "permission mode (change it later with /mode or shift+tab)").choices(
        PERMISSION_MODES.map((m) => m.mode),
      ),
    )
    .option("-y, --yes", "shortcut for --mode auto (no approval prompts; deny-list still applies)")
    .option("-v, --verbose", "show routing tables, reasoning and tool output summaries");

interface ChatFlags extends CommonFlags {
  continue?: boolean;
  /** true: pick from a list; a string: that session id (or a unique prefix). */
  resume?: boolean | string;
}

function sessionOptions(f: CommonFlags, extra: Partial<SessionOptions> = {}): SessionOptions {
  const privacy = f.cloud ? "cloud-allowed" : f.privacy;
  const workspace = path.resolve(f.cwd ?? process.cwd());
  return {
    workspace,
    toolOutputDir: path.join(projectDir(userConfigDir(), workspace), "tool-output"),
    ...(f.config ? { configPath: path.resolve(f.config) } : {}),
    ...(f.trustProject ? { trustProject: true } : {}),
    ...(f.yes ? { permissionMode: "auto" as const } : f.mode ? { permissionMode: f.mode } : {}),
    routingDefaults: {
      ...(f.latency ? { latency: f.latency } : {}),
      ...(privacy ? { privacy } : {}),
      ...(f.budget ? { budget: f.budget } : {}),
    },
    ...extra,
  };
}

function runOptions(f: CommonFlags): RunOptions {
  const capabilities = f.capability
    ?.split(",")
    .map((c) => c.trim())
    .filter((c): c is Capability => (CAPABILITIES as readonly string[]).includes(c));
  return {
    ...(f.model ? { model: f.model } : {}),
    hints: {
      ...(f.complexity ? { complexity: f.complexity } : {}),
      ...(capabilities?.length ? { capabilities } : {}),
    },
  };
}

function printWarnings(s: Session): void {
  for (const w of s.warnings) console.log(pc.yellow(`! ${w}`));
}

// ---- chat (default command) ------------------------------------------------------------------------------

async function chat(promptWords: string[], f: ChatFlags): Promise<void> {
  const interactive = process.stdin.isTTY === true;
  const workspace = sessionOptions(f).workspace;
  // Like Claude Code, everything is kept per folder: ~/.bee/projects/<folder>/{history,<session>.jsonl}.
  const history = new PromptHistory(path.join(projectDir(userConfigDir(), workspace), "history"));
  const store = new SessionStore(userConfigDir(), workspace);
  const rl = interactive
    ? createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: true,
        history: history.forReadline(),
        historySize: 1000,
        removeHistoryDuplicates: true,
        completer: completeCommand,
      })
    : undefined;
  const screen = new Screen();
  restoreCursorOnExit();
  const menu = rl ? new SlashMenu(rl, process.stdin, process.stdout, () => screen.width) : undefined;
  // readline records every answered question in ↑/↓ history, permission answers ("y") included; drop those.
  let rlHistory: string[] | undefined;
  rl?.on("history", (h: string[]) => (rlHistory = h));
  const forgetAnswer = (raw: string) => {
    if (rlHistory?.[0] === raw) rlHistory.shift();
  };
  const session = await createSession(
    sessionOptions(f, {
      sessionId: store.id, // the trace is named after the saved conversation
      ...(rl ? { prompter: new TerminalPrompter(rl, screen, forgetAnswer) } : {}),
    }),
  );
  setAccent(session.config.ui.accent);
  installTextColor();
  printWarnings(session);
  session.agent.on(createRenderer({ verbose: f.verbose === true, screen }));
  // The session file keeps the full transcript; a compaction appends the new model-visible history.
  session.agent.on((e) => {
    if (e.type === "compaction") store.markCompacted(session.agent.messages, e);
  });
  const baseRun = runOptions(f);

  let current: AbortController | undefined;
  let lastSigint = 0;
  const onSigint = () => {
    if (current?.signal.aborted) {
      // Something ignored the first interrupt: don't leave the user stuck, quit (the session is saved).
      screen.print(pc.yellow("  (quitting)"));
      void shutdown(130);
      setTimeout(() => process.exit(130), 3000).unref(); // in case cleanup itself hangs
    } else if (current) {
      current.abort(new Error("interrupted"));
      screen.print(pc.yellow("  (interrupting… ctrl+c again to quit)"));
    } else if (Date.now() - lastSigint < 2000) {
      void shutdown(0);
    } else {
      lastSigint = Date.now();
      console.log(muted("\n(press Ctrl+C again or type /exit to quit)"));
    }
  };
  if (rl) rl.on("SIGINT", onSigint);
  else process.on("SIGINT", onSigint);

  const shutdown = async (code: number) => {
    screen.stop();
    rl?.close();
    store.save(session.agent.messages);
    await session.close();
    if (session.agent.messages.length > 0 && existsSync(store.file))
      console.log(muted(`resume this conversation with: bee --resume ${store.id}`));
    if (session.tracer && existsSync(session.tracer.file))
      console.log(muted(`trace: ${session.tracer.file}`));
    process.exit(code);
  };

  /** Runs `fn` so that Ctrl+C interrupts it (a turn, or /compact). */
  const interruptible: Interruptible = async (fn) => {
    current = new AbortController();
    try {
      return await fn(current.signal);
    } finally {
      current = undefined;
      screen.stop(); // a turn stops the status line on turn_end; other steps have no such event
    }
  };

  const runTurn = async (prompt: string, opts: RunOptions) => {
    current = new AbortController();
    try {
      return await session.agent.run(prompt, {
        ...opts,
        signal: current.signal,
        // save as the turn goes, so a crash or a closed terminal loses at most the step that was running
        onCheckpoint: () => store.save(session.agent.messages),
      });
    } finally {
      current = undefined;
      if (!store.save(session.agent.messages))
        console.log(pc.yellow(`! could not save the conversation to ${shortPath(store.dir)}`));
    }
  };

  // --continue / --resume <id> (a bare --resume opens the picker once the REPL is up)
  let resumed: SavedSession | undefined;
  if (f.continue || typeof f.resume === "string") {
    const saved = f.continue ? store.latest() : store.load(f.resume as string);
    resumed = saved;
    if (saved) resumeSession(session, store, saved);
    else
      console.log(
        pc.yellow(
          f.continue
            ? "! no earlier conversation in this folder; starting a new one"
            : `! no conversation "${String(f.resume)}" in this folder; starting a new one`,
        ),
      );
  }

  // One-shot: `bee "fix the failing test"`
  if (promptWords.length > 0) {
    const result = await runTurn(promptWords.join(" "), baseRun);
    await shutdown(result.stopReason === "done" ? 0 : 1);
    return;
  }
  if (!rl) {
    console.error('stdin is not a terminal; pass the prompt as an argument: bee "<prompt>"');
    await shutdown(2);
    return;
  }

  // Interactive REPL
  const state: RunOptions = { ...baseRun };
  const resumeAtStart = f.resume === true;
  const choose: Choose | undefined = menu
    ? (title, items) =>
        pick({
          title,
          items,
          capture: (h) => menu.capture(h),
          out: process.stdout,
          width: () => screen.width,
        })
    : undefined;
  const selected = session.agent.selectedModel(state.model);
  console.log(
    banner({
      version: VERSION,
      workspace: session.agent.workspaceRoot,
      model: selected,
      ...(selected === AUTO ? { routing: session.routing.defaults } : {}),
      width: screen.width,
    }),
  );
  if (session.agent.messages.length > 0)
    console.log(transcriptReplay(resumed?.transcript ?? session.agent.messages));
  const run = (line: string) =>
    slashCommand(line, session, state, history, store, choose, screen.width, interruptible);
  if (resumeAtStart) await run("/resume");
  // Shift+Tab cycles the permission mode at the prompt; auto is in the cycle only if the session began in it.
  const autoInCycle = session.permissions.mode === "auto";
  const promptText = () => prompt(session.permissions.mode);
  const cycleMode = () => session.permissions.setMode(nextMode(session.permissions.mode, autoInCycle));
  for (;;) {
    let line: string;
    try {
      console.log(
        "\n" +
          promptHeader(
            session.agent.selectedModel(state.model),
            session.agent.workspaceRoot,
            session.agent.contextTokens,
            session.agent.lastModel,
          ),
      );
      line = await readPrompt(rl, menu, promptText, cycleMode);
    } catch {
      break; // readline closed (Ctrl+D)
    }
    if (!line.trim()) continue;
    history.add(line);
    if (line.startsWith("/")) {
      const quit = await run(line.trim());
      if (quit) break;
      continue;
    }
    await runTurn(line, state);
  }
  await shutdown(0);
}

/**
 * Reads one prompt; a trailing backslash continues on the next line. Shift+Tab runs `onShiftTab` and, on
 * the first line, redraws the prompt in place (it shows the permission mode) without touching the input.
 */
async function readPrompt(
  rl: Interface,
  menu?: SlashMenu,
  promptText: () => string = () => prompt(),
  onShiftTab?: () => void,
): Promise<string> {
  const lines: string[] = [];
  let continuing = false;
  if (menu) {
    menu.active = true;
    menu.onShiftTab = onShiftTab
      ? () => {
          onShiftTab();
          if (continuing) return;
          rl.setPrompt(promptText());
          rl.prompt(true);
        }
      : undefined;
  }
  try {
    let next = await rl.question(promptText());
    continuing = true;
    while (next.endsWith("\\")) {
      lines.push(next.slice(0, -1));
      next = await rl.question(CONTINUATION);
    }
    lines.push(next);
  } finally {
    menu?.close();
  }
  return lines.join("\n");
}

/** Load a saved conversation into the agent; later turns are appended to the same session file. */
/** " (92% from cache)" when the provider reported cache hits. */
function cacheNote(u: Usage): string {
  const rate = cacheHitRate(u);
  return rate === undefined ? "" : muted(` (${Math.round(rate * 100)}% from cache)`);
}

function resumeSession(s: Session, store: SessionStore, saved: SavedSession): void {
  store.save(s.agent.messages); // keep what was going on before switching
  s.agent.restore(saved.messages);
  store.adopt(saved);
  s.tracer?.switchTo(saved.id); // later turns go on in the same trace
  console.log(
    `${muted("✔")} resumed ${pc.bold(sessionChoice(saved).label)} ` +
      muted(`· ${saved.messageCount} messages · ${saved.id}`),
  );
}

/** Lets the user pick from a list with the arrow keys; undefined when cancelled. */
type Choose = (title: string, items: PickItem[]) => Promise<string | undefined>;

/** Runs a long step so that Ctrl+C aborts its signal. */
type Interruptible = <T>(fn: (signal: AbortSignal) => Promise<T>) => Promise<T>;

const fmtCtx = (n: number) => (n >= 1_000_000 ? `${n / 1_000_000}M` : `${Math.round(n / 1000)}k`);

/** Enabled models plus "auto", with provider, locality, context size and reachability. */
async function modelChoices(s: Session, current: string): Promise<PickItem[]> {
  const status = await s.agent.refreshAvailability();
  const items: PickItem[] = s.models
    .filter((m) => m.enabled)
    .map((m) => {
      const st = s.unconfiguredProviders.includes(m.provider)
        ? "unconfigured"
        : status.get(m.provider)
          ? "up"
          : "down";
      return {
        value: m.name,
        label: m.name,
        detail: `${m.provider} · ${m.locality} · ${fmtCtx(m.contextWindow)} ctx · ${st}`,
        current: m.name === current,
      };
    });
  items.push({
    value: AUTO,
    label: AUTO,
    detail: "router picks a model per turn",
    current: current === AUTO,
  });
  return items;
}

/**
 * Switch the session's model and remember it in ~/.bee/config.json, so the next session starts with it.
 * `undefined` forgets it (bee then picks automatically). A one-off --model for this session is dropped.
 */
function switchModel(s: Session, state: RunOptions, model: string | undefined): void {
  delete state.model;
  s.agent.setModel(model);
  const now = s.agent.selectedModel();
  console.log(`model: ${pc.bold(now)}${model === undefined ? muted("  (automatic choice)") : ""}`);
  try {
    saveUserModel(s.loaded.userFile, model);
    console.log(
      muted(`  ${model === undefined ? "removed from" : "saved to"} ${shortPath(s.loaded.userFile)}`),
    );
  } catch (err) {
    console.log(pc.yellow(`! could not save the choice: ${(err as Error).message}`));
  }
  if (s.loaded.projectModel && s.loaded.projectModel !== model)
    console.log(
      pc.yellow(
        `! this folder's .bee/config.json sets "model": "${s.loaded.projectModel}"; new sessions here start with that`,
      ),
    );
}

async function slashCommand(
  line: string,
  s: Session,
  state: RunOptions,
  history: PromptHistory,
  store: SessionStore,
  choose?: Choose,
  width = 80,
  interruptible: Interruptible = (fn) => fn(new AbortController().signal),
): Promise<boolean> {
  const [word = "", ...rest] = line.split(/\s+/);
  const arg = rest.join(" ");
  const cmd = resolveCommand(word) ?? word;
  switch (cmd) {
    case "/exit":
      return true;
    case "/help":
      console.log(helpText());
      return false;
    case "/history": {
      const n = Math.max(1, Number.parseInt(arg, 10) || 20);
      const all = history.list().filter((p) => p !== line);
      const shown = all.slice(-n);
      if (shown.length === 0) console.log(muted("  no history yet"));
      const width = String(all.length).length;
      shown.forEach((p, i) => {
        const num = String(all.length - shown.length + i + 1).padStart(width);
        console.log(`  ${muted(num)}  ${p.replace(/\n/g, muted(" ↵ "))}`);
      });
      console.log(muted(`  ${history.file} · ↑/↓ to recall`));
      return false;
    }
    case "/resume": {
      let id: string | undefined = arg || undefined;
      if (!id) {
        const sessions = store.list(30).filter((x) => x.id !== store.id || s.agent.messages.length > 0);
        if (sessions.length === 0) {
          console.log(muted("  no saved conversations in this folder yet"));
          return false;
        }
        if (!choose) {
          for (const x of sessions) {
            const c = sessionChoice(x);
            console.log(`  ${muted(x.id)}  ${c.label}  ${muted(c.detail)}`);
          }
          console.log(muted("  /resume <id> continues one"));
          return false;
        }
        id = await choose(
          "Resume a conversation",
          sessions.map((x) => sessionChoice(x, { current: x.id === store.id })),
        );
        if (id === undefined) {
          console.log(muted("  cancelled"));
          return false;
        }
      }
      if (id === store.id) {
        console.log(muted("  that is the current conversation"));
        return false;
      }
      const saved = store.load(id);
      if (!saved) {
        console.log(pc.yellow(`  no conversation "${id}" in this folder`) + muted(" · /resume lists them"));
        return false;
      }
      resumeSession(s, store, saved);
      console.log(transcriptReplay(saved.transcript));
      return false;
    }
    case "/route":
      if (!arg) console.log("usage: /route <prompt>");
      else printSelection(await s.agent.plan(arg, { ...state, model: AUTO }));
      return false;
    case "/model":
    case "/models": {
      const choices = [...s.models.filter((m) => m.enabled).map((m) => m.name), AUTO];
      if (!arg && choose) {
        process.stdout.write(muted("  checking providers…"));
        const items = await modelChoices(s, s.agent.selectedModel(state.model));
        process.stdout.write("\r\x1b[2K");
        const picked = await choose("Select a model", items);
        if (picked === undefined)
          console.log(muted(`  model unchanged: ${s.agent.selectedModel(state.model)}`));
        else switchModel(s, state, picked);
        return false;
      }
      if (!arg) {
        const current = s.agent.selectedModel(state.model);
        for (const c of choices)
          console.log(
            `  ${c === current ? pc.bold("●") : muted("○")} ${c}${c === AUTO ? muted("  (router picks per turn)") : ""}`,
          );
        console.log(muted("  /model <name> switches · /model default goes back to the automatic choice"));
        return false;
      }
      if (arg !== "default" && !choices.includes(arg)) {
        console.log(pc.red(`unknown model; choices: ${choices.join(", ")}`));
        return false;
      }
      switchModel(s, state, arg === "default" ? undefined : arg);
      return false;
    }
    case "/mode": {
      const current = s.permissions.mode;
      let mode = arg;
      if (!mode) {
        if (!choose) {
          for (const m of PERMISSION_MODES)
            console.log(
              `  ${m.mode === current ? pc.bold("●") : muted("○")} ${m.mode}  ${muted(m.description)}`,
            );
          console.log(muted("  /mode <name> switches · shift+tab cycles"));
          return false;
        }
        const picked = await choose(
          "Permission mode",
          PERMISSION_MODES.map((m) => ({
            value: m.mode,
            label: m.mode,
            detail: m.description,
            current: m.mode === current,
          })),
        );
        if (picked === undefined) {
          console.log(muted(`  mode unchanged: ${current}`));
          return false;
        }
        mode = picked;
      }
      const known = PERMISSION_MODES.find((m) => m.mode === mode);
      if (!known) {
        console.log(pc.red(`unknown mode; choices: ${PERMISSION_MODES.map((m) => m.mode).join(", ")}`));
        return false;
      }
      s.permissions.setMode(known.mode);
      console.log(modeNotice(known.mode));
      return false;
    }
    case "/privacy":
    case "/budget":
    case "/latency": {
      const key = cmd.slice(1) as "privacy" | "budget" | "latency";
      const allowed: readonly string[] = { privacy: PRIVACY_LEVELS, budget: BUDGETS, latency: LATENCIES }[
        key
      ];
      if (!allowed.includes(arg)) console.log(`usage: ${cmd} <${allowed.join("|")}>`);
      else Object.assign(s.routing.defaults, { [key]: arg });
      console.log(
        `${key}: ${s.routing.defaults[key]}` +
          (s.agent.selectedModel(state.model) === AUTO ? "" : muted("  (only used with /model auto)")),
      );
      return false;
    }
    case "/trace":
      if (s.tracer) openTraceView(s.tracer.file);
      else console.log(muted("  tracing is off (trace.enabled in ~/.bee/config.json)"));
      return false;
    case "/cost": {
      const t = s.agent.totals;
      console.log(
        `  ${muted("session")}  ${totalInputTokens(t.usage).toLocaleString()} in${cacheNote(t.usage)} · ${t.usage.outputTokens.toLocaleString()} out tokens · ${pc.bold(`$${t.costUsd.toFixed(4)}`)}` +
          muted(`  ·  context ~${s.agent.contextTokens.toLocaleString()} tokens`),
      );
      return false;
    }
    case "/context":
      console.log(contextView(s.agent.contextBreakdown(state.model), width));
      return false;
    case "/compact": {
      if (s.agent.messages.length < 2) {
        console.log(muted("  nothing to compact yet"));
        return false;
      }
      // The renderer prints the result (the compaction event) and any warning.
      const result = await interruptible((signal) =>
        s.agent.compact({
          ...(arg ? { focus: arg } : {}),
          ...(state.model ? { model: state.model } : {}),
          signal,
        }),
      ).catch((err: unknown) => {
        console.log(pc.red(`  compaction failed: ${(err as Error).message}`));
        return null;
      });
      if (result === undefined)
        console.log(muted("  nothing to compact (or interrupted); the conversation is unchanged"));
      if (!store.save(s.agent.messages))
        console.log(pc.yellow(`! could not save the conversation to ${shortPath(store.dir)}`));
      return false;
    }
    case "/reset":
    case "/clear": {
      const freed = s.agent.contextTokens;
      const messages = s.agent.messages.length;
      store.save(s.agent.messages);
      s.agent.reset();
      store.startNew(); // the old conversation stays available in /resume
      s.tracer?.switchTo(store.id); // and /trace shows only the new one
      if (cmd === "/clear" && process.stdout.isTTY) process.stdout.write(CLEAR_SCREEN);
      console.log(resetNotice(messages, freed));
      return false;
    }
    default: {
      const near = matchCommands(word.slice(0, 3)).map((c) => c.name);
      console.log(
        pc.yellow(`  unknown command ${word}`) +
          muted(near.length ? ` · did you mean ${near.join(", ")}?` : " · type / to see commands"),
      );
      return false;
    }
  }
}

// ---- other commands --------------------------------------------------------------------------------------

async function printModels(s: Session): Promise<void> {
  const status = await s.agent.refreshAvailability();
  console.log(
    pc.bold("model                 provider   locality  ctx      speed   skills g/c/r/a  $/MTok   status"),
  );
  for (const m of s.models) {
    const st = !m.enabled
      ? muted("disabled")
      : s.unconfiguredProviders.includes(m.provider)
        ? pc.yellow("unconfigured")
        : status.get(m.provider)
          ? pc.green("up")
          : pc.red("down");
    const skills = `${m.skills.general}/${m.skills.coding}/${m.skills.reasoning}/${m.skills.architecture}`;
    console.log(
      `${m.name.padEnd(21)} ${m.provider.padEnd(10)} ${m.locality.padEnd(9)} ${String(m.contextWindow).padEnd(8)} ${m.speed.padEnd(7)} ${skills.padEnd(15)} ${blendedCost(m).toFixed(2).padEnd(8)} ${st}`,
    );
  }
}

/** Renders a JSONL trace to an .html page beside it and opens that in the default browser. */
function openTraceView(traceFile: string): void {
  if (!existsSync(traceFile)) {
    console.log(muted(`  nothing traced yet (${shortPath(traceFile)})`));
    return;
  }
  const { file, html } = traceHtmlFile(traceFile);
  writeFileSync(file, html);
  console.log(`  trace view: ${pc.underline(file)}`);
  const [cmd, args] =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", '""', `"${file}"`]] // verbatim: cmd needs these quotes as typed
      : [process.platform === "darwin" ? "open" : "xdg-open", [file]];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsVerbatimArguments: true })
      .on("error", () => {
        console.log(muted("  (could not open a browser; open the file above yourself)"));
      })
      .unref();
  } catch {
    console.log(muted("  (could not open a browser; open the file above yourself)"));
  }
}

async function doctor(f: CommonFlags): Promise<void> {
  const s = await createSession(sessionOptions(f));
  const major = Number(process.versions.node.split(".")[0]);
  console.log(
    pc.bold("Node: ") +
      process.versions.node +
      (major < 22 ? pc.yellow("  (Node 20 is end-of-life; upgrade to 22 or 24 LTS)") : ""),
  );
  console.log(pc.bold("Workspace: ") + s.agent.workspaceRoot);
  console.log(pc.bold("Config sources:"));
  for (const src of s.loaded.sources) console.log(`  ${src}`);
  printWarnings(s);
  for (const p of s.unconfiguredProviders) {
    console.log(
      pc.yellow(
        `! provider "${p}" is unconfigured (its baseUrl uses an unset environment variable: ${s.config.providers[p]?.baseUrl})`,
      ),
    );
  }
  console.log(pc.bold("\nModels:"));
  await printModels(s);
  console.log(
    pc.bold("\nTools: ") +
      s.tools
        .list()
        .map((t) => t.name)
        .join(", "),
  );
  const found = instructionFiles(path.resolve(f.cwd ?? "."));
  console.log(
    pc.bold("Project instructions: ") +
      (found.length ? found.join(", ") : muted("none (add AGENTS.md to guide the agent)")),
  );
  console.log(
    pc.bold("Model: ") +
      s.agent.selectedModel() +
      (s.config.model ? "" : muted('  (no "model" in config; first reachable model)')),
  );
  console.log(
    pc.bold("Routing (model auto): ") +
      JSON.stringify(s.config.routing.defaults) +
      ` · classifier: ${s.config.routing.classifier}`,
  );
  console.log(pc.bold("Permissions: ") + s.config.permissions.mode);
  await s.close();
}

const INIT_TEMPLATE: Record<string, unknown> = {
  model: "claude-sonnet",
  providers: {
    lan: { type: "openai-compatible", baseUrl: "http://192.168.1.50:11434/v1", apiKeyEnv: "BEE_LAN_API_KEY" },
  },
  models: {
    "lan-model": {
      provider: "lan",
      model: "your-model-id",
      locality: "lan",
      contextWindow: 32768,
      maxOutputTokens: 4096,
      speed: "normal",
      skills: { general: 4, coding: 4, reasoning: 4, architecture: 3 },
      toolCalling: "native",
      enabled: false,
    },
  },
  permissions: { mode: "ask", allowedCommands: ["git status", "git diff", "git log", "npm test"] },
};

async function init(opts: { fromPi?: boolean; force?: boolean }): Promise<void> {
  const dir = userConfigDir();
  const file = path.join(dir, "config.json");
  if (existsSync(file) && !opts.force) {
    console.log(`${file} already exists; not overwriting (use --force).`);
    return;
  }
  let config = INIT_TEMPLATE;
  if (opts.fromPi) {
    const imported = await importFromPi();
    for (const n of imported.notes) console.log(muted(`  ${n}`));
    const first = Object.keys(imported.config.models)[0];
    config = { ...INIT_TEMPLATE, ...(first ? { model: first } : {}), ...imported.config };
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
  console.log(
    `wrote ${file} (model: ${String(config.model)})\nReview providers/models (context size), then run: bee doctor`,
  );
}

// ---- wiring ----------------------------------------------------------------------------------------------

const program = new Command()
  .name("bee")
  .description("A coding agent (optional multi-criteria model routing with --model auto)")
  .version(VERSION)
  .enablePositionalOptions();

withCommon(program.argument("[prompt...]", "run a single task; omit for an interactive session"))
  .option("-c, --continue", "continue the most recent conversation in this folder")
  .option("-r, --resume [id]", "continue an earlier conversation in this folder (no id: pick from a list)")
  .action((prompt: string[], f: ChatFlags) => chat(prompt, f));

withCommon(
  program
    .command("route")
    .description("explain which model the router (--model auto) would pick for a prompt (no model is called)")
    .argument("<prompt...>"),
).action(async (prompt: string[], f: CommonFlags) => {
  const s = await createSession(sessionOptions(f, { minimal: true }));
  printWarnings(s);
  printSelection(await s.agent.plan(prompt.join(" "), { ...runOptions(f), model: f.model ?? AUTO }));
  await s.close();
});

withCommon(
  program.command("models").description("list configured models and whether their providers are reachable"),
).action(async (f: CommonFlags) => {
  const s = await createSession(sessionOptions(f, { minimal: true }));
  await printModels(s);
  await s.close();
});

withCommon(program.command("doctor").description("check configuration, providers, tools")).action(
  (f: CommonFlags) => doctor(f),
);

withCommon(program.command("config").description("print the effective configuration")).action(
  async (f: CommonFlags) => {
    const s = await createSession(sessionOptions(f, { minimal: true }));
    console.log(JSON.stringify(s.config, null, 2));
    await s.close();
  },
);

program
  .command("trace")
  .description(
    "open a conversation's trace (default: the latest) as a readable page: every prompt, model call and tool call",
  )
  .argument("[session]", "a session id or unique prefix (as for --resume), or a .jsonl trace file")
  .option("--config <file>", "user config file (default: ~/.bee/config.json)")
  .action(async (arg: string | undefined, f: { config?: string }) => {
    if (arg && existsSync(arg)) return openTraceView(path.resolve(arg));
    const s = await createSession(
      sessionOptions({ ...(f.config ? { config: f.config } : {}) }, { minimal: true }),
    );
    await s.close();
    const dir = s.config.trace.dir;
    const target = arg ? findTrace(dir, arg) : latestTrace(dir);
    if (!target) throw new Error(`no traces in ${dir} yet`);
    openTraceView(target);
  });

program
  .command("init")
  .description("create ~/.bee/config.json from a template")
  .option("--from-pi", "import OpenAI-compatible providers from pi (~/.pi/agent/models.json)")
  .option("--force", "overwrite an existing config")
  .action((opts: { fromPi?: boolean; force?: boolean }) => init(opts));

program.parseAsync().catch((err: unknown) => {
  console.error(pc.red(`✘ ${err instanceof Error ? err.message : String(err)}`));
  process.exit(1);
});
