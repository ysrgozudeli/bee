import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Interface } from "node:readline/promises";
import { describe, expect, it } from "vitest";
import {
  completeCommand,
  helpText,
  matchCommands,
  renderMenu,
  resolveCommand,
  SLASH_COMMANDS,
} from "../src/cli/commands.js";
import { PromptHistory } from "../src/cli/history.js";
import { visibleLength } from "../src/cli/screen.js";
import { SlashMenu } from "../src/cli/slash-menu.js";
import { tempDir } from "./helpers.js";

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

describe("slash commands", () => {
  it("lists every command, reset first, when only / is typed", () => {
    const names = matchCommands("/").map((c) => c.name);
    expect(names).toEqual(SLASH_COMMANDS.map((c) => c.name));
    expect(names.slice(0, 2)).toEqual(["/reset", "/clear"]);
  });

  it("filters by prefix, including aliases, and ignores lines with arguments", () => {
    expect(matchCommands("/r").map((c) => c.name)).toEqual(["/reset", "/resume", "/route"]);
    expect(matchCommands("/re").map((c) => c.name)).toEqual(["/reset", "/resume"]);
    expect(matchCommands("/rese").map((c) => c.name)).toEqual(["/reset"]);
    expect(matchCommands("/ne").map((c) => c.name)).toEqual(["/reset"]);
    expect(matchCommands("/model x")).toEqual([]);
    expect(matchCommands("hello")).toEqual([]);
  });

  it("resolves aliases to the canonical command", () => {
    expect(resolveCommand("/new")).toBe("/reset");
    expect(resolveCommand("/quit")).toBe("/exit");
    expect(resolveCommand("/nope")).toBeUndefined();
  });

  it("completes with tab: unique match fully, otherwise the common prefix, never a list", () => {
    expect(completeCommand("/his")).toEqual([["/history "], "/his"]);
    expect(completeCommand("/mo")).toEqual([["/mode"], "/mo"]); // /mode, /model, /models
    expect(completeCommand("/mode")).toEqual([[], "/mode"]);
    expect(completeCommand("/rese")).toEqual([["/reset "], "/rese"]);
    expect(completeCommand("/re")).toEqual([["/res"], "/re"]); // "/reset" and "/resume" share "/res"
    expect(completeCommand("/r")).toEqual([[], "/r"]); // "/reset" and "/route" share only "/r"
    expect(completeCommand("fix the bug")).toEqual([[], "fix the bug"]);
  });

  it("renders a menu that fits the terminal and says when nothing matches", () => {
    const lines = renderMenu("/", 60);
    expect(lines).toHaveLength(Math.min(SLASH_COMMANDS.length, 12) + 1); // 12 shown, "… more" for the rest
    for (const l of lines) expect(visibleLength(l)).toBeLessThan(60);
    expect(strip(lines[0]!)).toMatch(/^ {2}\/reset .*\/new +reset the context/);
    expect(strip(renderMenu("/zz", 80).join("\n"))).toContain("no matching command");
  });

  it("generates /help from the same table, with keyboard shortcuts", () => {
    const help = strip(helpText());
    for (const c of SLASH_COMMANDS) expect(help).toContain(c.name);
    expect(help).toContain("ctrl+a / ctrl+e");
  });
});

/**
 * Just enough of readline for the menu: a line, a cursor column, \`write()\`, and a keypress listener
 * registered first (as readline's is) that types characters, deletes, and recalls history on ↑.
 */
function setup() {
  const input = new EventEmitter();
  let out = "";
  const submitted: string[] = [];
  const rl = Object.assign(new EventEmitter(), {
    line: "",
    getCursorPos: () => ({ rows: 0, cols: 4 + rl.line.length }),
    write(text: string | null, key?: { ctrl?: boolean; name?: string }) {
      if (text) rl.line += text;
      else if (key?.ctrl && key.name === "u") rl.line = "";
    },
  });
  input.on("keypress", (s: string | undefined, key: { name?: string } | undefined) => {
    if (key?.name === "return") {
      submitted.push(rl.line);
      rl.line = "";
    } else if (key?.name === "backspace") rl.line = rl.line.slice(0, -1);
    else if (key?.name === "up") rl.line = "previous prompt from history";
    else if (s && s.length === 1) rl.line += s;
  });
  const menu = new SlashMenu(
    rl as unknown as Interface,
    input,
    { write: (x: string) => (out += x) },
    () => 100,
  );
  menu.active = true;
  const type = (text: string) => {
    for (const ch of text) input.emit("keypress", ch, { name: ch });
  };
  const press = (name: string) => input.emit("keypress", undefined, { name });
  return { rl, menu, type, press, submitted, output: () => out, clearOutput: () => (out = "") };
}

describe("SlashMenu", () => {
  it("draws matches under the prompt and puts the cursor back", () => {
    const m = setup();
    m.type("/cl");
    expect(strip(m.output())).toContain("/clear");
    expect(m.output().endsWith("\x1b[1A\x1b[8G")).toBe(true); // one row down and back, column after "/cl"
    m.clearOutput();
    m.press("backspace");
    m.press("backspace");
    m.press("backspace");
    expect(m.output().endsWith("\x1b[1B\r\x1b[J\x1b[1A\x1b[5G")).toBe(true); // erased once the / is gone
  });

  it("highlights the top match, and moves with ↓/↑ wrapping around", () => {
    const m = setup();
    const lastDraw = () => strip(m.output().split("\r\n\x1b[J").at(-1)!);
    m.type("/r"); // /reset, /resume, /route
    expect(lastDraw()).toMatch(/› \/reset/); // top match highlighted from the start
    m.press("down");
    expect(lastDraw()).toMatch(/› \/resume/);
    m.press("down");
    expect(lastDraw()).toMatch(/› \/route/);
    m.press("down"); // past the last entry: back to the top
    expect(lastDraw()).toMatch(/› \/reset/);
    m.press("up"); // and ↑ from the top wraps to the bottom
    expect(lastDraw()).toMatch(/› \/route/);
    expect(m.rl.line).toBe("/r"); // readline never saw the arrows
  });

  it("runs the top match on Enter when nothing was moved", () => {
    const m = setup();
    m.type("/mod"); // /model, /models
    m.press("return");
    expect(m.submitted).toEqual(["/model"]);
  });

  it("submits the typed text as is after Esc closes the menu", () => {
    const m = setup();
    m.type("/r");
    m.press("escape");
    m.press("return");
    expect(m.submitted).toEqual(["/r"]);
  });

  it("leaves ↑/↓ to readline's history when the menu is closed", () => {
    const m = setup();
    m.press("up");
    expect(m.rl.line).toBe("previous prompt from history");
    const n = setup();
    n.type("/model x"); // has an argument: no menu
    n.press("up");
    expect(n.rl.line).toBe("previous prompt from history");
    const e = setup();
    e.type("/r");
    e.press("escape"); // hidden
    e.press("up");
    expect(e.rl.line).toBe("previous prompt from history");
  });

  it("runs a highlighted command on Enter, or fills it in when it needs an argument", () => {
    const m = setup();
    m.type("/c"); // /clear, /compact, /cost
    m.press("down");
    m.press("down");
    m.press("return");
    expect(m.submitted).toEqual(["/cost"]);

    const a = setup();
    a.type("/ro"); // /route <prompt>
    a.press("return");
    expect(a.submitted).toEqual([]);
    expect(a.rl.line).toBe("/route ");

    const o = setup();
    o.type("/mo"); // /model [alias|auto|default]: the argument is optional, so it runs (opens the picker)
    o.press("return");
    expect(o.submitted).toEqual(["/model"]);
  });

  it("sends every key to a capture handler, and none to readline, until released", () => {
    const m = setup();
    const seen: string[] = [];
    const release = m.menu.capture((_s, key) => seen.push(key?.name ?? ""));
    m.type("/r");
    m.press("down");
    m.press("return");
    expect(seen).toEqual(["/", "r", "down", "return"]);
    expect(m.rl.line).toBe("");
    expect(m.submitted).toEqual([]);
    expect(m.output()).toBe("");
    release();
    m.type("x");
    expect(m.rl.line).toBe("x");
  });

  it("accepts the highlight with Tab, and submits an exact command as typed", () => {
    const m = setup();
    m.type("/h"); // /history, /help
    m.press("tab"); // the top match is highlighted already
    expect(m.rl.line).toBe("/history ");
    const n = setup();
    n.type("/cost");
    n.press("return");
    expect(n.submitted).toEqual(["/cost"]);
  });

  it("ignores keys while inactive (during a turn) but still forwards them", () => {
    const m = setup();
    m.menu.active = false;
    m.type("/r");
    m.press("down");
    expect(m.output()).toBe("");
    expect(m.rl.line).toBe("/r");
  });
});

describe("PromptHistory", () => {
  it("persists prompts across instances, newest first for readline, multi-line intact", () => {
    const file = path.join(tempDir(), "sub", "history");
    const h = new PromptHistory(file);
    h.add("first");
    h.add("first"); // consecutive duplicate skipped
    h.add("line one\nline two");
    h.add("   ");
    const again = new PromptHistory(file);
    expect(again.list()).toEqual(["first", "line one\nline two"]);
    expect(again.forReadline()).toEqual(["line one line two", "first"]);
  });

  it("caps its size and survives a corrupt file", () => {
    const file = path.join(tempDir(), "history");
    writeFileSync(file, '"ok"\nnot json\n42\n"also ok"\n');
    const h = new PromptHistory(file, 5);
    expect(h.list()).toEqual(["ok", "also ok"]);
    for (let i = 0; i < 20; i++) h.add(`p${i}`);
    expect(new PromptHistory(file, 5).list()).toEqual(["p15", "p16", "p17", "p18", "p19"]);
    expect(readFileSync(file, "utf8").split("\n").filter(Boolean).length).toBeLessThanOrEqual(7);
  });
});
