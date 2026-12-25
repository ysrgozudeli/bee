import { afterEach, describe, expect, it, vi } from "vitest";
import {
  banner,
  box,
  contextView,
  createRenderer,
  HONEYCOMB,
  modeNotice,
  prompt,
  promptHeader,
  resetNotice,
  rule,
  shortPath,
  styleMarkdown,
} from "../src/cli/render.js";
import { fitToWidth, Screen, visibleLength, type ScreenStream } from "../src/cli/screen.js";
import { beeMark, colorDepth, greyCode, makeAccent, makeGrey, supportsEmoji, tintText } from "../src/cli/theme.js";

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

const fakeStream = (tty: boolean, columns = 60): ScreenStream & { buf: string } => {
  const s = {
    buf: "",
    isTTY: tty,
    columns,
    write(chunk: string) {
      s.buf += chunk;
      return true;
    },
  };
  return s;
};

afterEach(() => vi.useRealTimers());

describe("fitToWidth", () => {
  it("leaves short strings alone and cuts long ones to the visible width", () => {
    expect(fitToWidth("abc", 10)).toBe("abc");
    const colored = "\x1b[33m" + "x".repeat(50) + "\x1b[39m";
    const cut = fitToWidth(colored, 10);
    expect(visibleLength(cut)).toBe(10);
    expect(strip(cut).endsWith("…")).toBe(true);
  });
});

describe("Screen", () => {
  it("prints plain lines and never draws a status line on a non-TTY", () => {
    const s = fakeStream(false);
    const screen = new Screen(s);
    screen.status("thinking");
    screen.print("hello");
    screen.stop();
    expect(s.buf).toBe("hello\n");
  });

  it("keeps the status line below printed output and cleans up after itself", () => {
    vi.useFakeTimers();
    const s = fakeStream(true, 40);
    const screen = new Screen(s, { live: true, interval: 50 });
    screen.status("thinking about a very long label that would otherwise wrap the terminal");
    expect(s.buf).toContain("\x1b[?25l"); // cursor hidden
    vi.advanceTimersByTime(120);
    screen.print("a log line");
    screen.stop();
    expect(s.buf.endsWith("\r\x1b[2K\x1b[?25h")).toBe(true); // line erased, cursor back
    // Every status redraw fits on one row, so nothing ever wraps (the cause of flicker/garbage).
    for (const seg of s.buf.split("\r\x1b[2K")) {
      const lastRow = strip(seg).split("\n").at(-1)!;
      expect(lastRow.length).toBeLessThan(40);
    }
    expect(strip(s.buf)).toContain("a log line\n");
  });

  it("pauses for questions and resumes afterwards", () => {
    vi.useFakeTimers();
    const s = fakeStream(true);
    const screen = new Screen(s, { live: true, interval: 50 });
    screen.status("working");
    screen.pause();
    const before = s.buf.length;
    vi.advanceTimersByTime(500);
    screen.print("question output");
    expect(s.buf.slice(before)).toBe("question output\n"); // no redraws while paused
    screen.resume();
    expect(strip(s.buf.slice(before))).toContain("working");
    screen.stop();
  });
});

describe("chrome helpers", () => {
  it("abbreviates the home directory like a shell prompt", () => {
    expect(shortPath("C:\\Users\\me\\proj", "C:\\Users\\me")).toBe("~/proj");
    expect(shortPath("/home/me", "/home/me")).toBe("~");
    expect(shortPath("/srv/app", "/home/me")).toBe("/srv/app");
  });

  it("draws boxes and rules within the terminal width", () => {
    const b = box(["short", "x".repeat(200)], 30).split("\n");
    for (const l of b) expect(visibleLength(l)).toBeLessThanOrEqual(30);
    expect(visibleLength(rule("done · 2 steps", 50))).toBe(49);
  });

  it("styles a little markdown without losing text", () => {
    const md = "# Title\n- item with `code` and **bold**\n```\nconst x = 1;\n```";
    expect(strip(styleMarkdown(md))).toBe("Title\n• item with code and bold\n```\nconst x = 1;\n```");
  });
});

describe("createRenderer", () => {
  it("renders a turn as log lines with a stats footer and stops the status line", () => {
    const s = fakeStream(false, 80);
    const render = createRenderer({ verbose: false, screen: new Screen(s) });
    const call = { id: "1", name: "read_file", arguments: {} };
    render({ type: "turn_start", prompt: "hi" });
    render({ type: "tool_start", call, summary: "read src/a.ts" });
    render({ type: "tool_end", call, result: { output: "nope", isError: true }, durationMs: 3 });
    render({
      type: "turn_end",
      text: "## Done\nAll **good**.",
      stopReason: "done",
      usage: { inputTokens: 1500, outputTokens: 20 },
      costUsd: 0,
      iterations: 2,
    });
    const text = strip(s.buf);
    expect(text).toContain("✘ read src/a.ts  3ms");
    expect(text).toContain("└ nope");
    expect(text).toContain("Done\nAll good.");
    expect(text).toMatch(/✔ ── done · 2 steps · 1\.5k→20 tok · \$0 · \d+\.\ds ─+/);
  });
});

describe("context reset chrome", () => {
  it("shows context size in the prompt only when there is some", () => {
    expect(strip(promptHeader("auto", "/srv/app", 12_300))).toBe("╭─ bee@auto /srv/app · ctx 12.3k");
    expect(strip(promptHeader("auto", "/srv/app", 0, "qwen"))).toBe("╭─ bee@auto→qwen /srv/app");
    expect(strip(promptHeader("qwen", "/srv/app", 0))).toBe("╭─ bee@qwen /srv/app");
  });

  it("shows a permission mode other than ask in the prompt line", () => {
    expect(strip(prompt())).toBe("╰─❯ ");
    expect(strip(prompt("ask"))).toBe("╰─❯ ");
    expect(strip(prompt("read-only"))).toBe("╰─ read-only ❯ ");
    expect(strip(modeNotice("accept-edits"))).toMatch(/^mode: accept-edits {2}edit files freely/);
  });

  it("reports what a reset dropped", () => {
    expect(strip(resetNotice(4, 2500))).toBe(
      "✔ context reset · dropped 4 messages (~2.5k tokens) · settings kept",
    );
    expect(strip(resetNotice(0, 0))).toContain("already empty");
  });
});

describe("contextView (/context)", () => {
  const base = {
    model: "qwen3-4b",
    contextWindow: 32_000,
    systemTokens: 1_500,
    toolTokens: 2_500,
    historyTokens: 12_000,
    totalTokens: 16_000,
    compactTarget: 23_000,
    compactAt: 0.75,
    maxOutputTokens: 1000,
    toolCount: 8,
    messageCount: 12,
  };

  it("draws a bar with the parts, the percentage and the compaction point", () => {
    const text = strip(contextView(base, 80));
    expect(text).toContain("context");
    expect(text).toContain("qwen3-4b");
    expect(text).toContain("32k window");
    expect(text).toContain("16k used");
    expect(text).toContain("50%");
    expect(text).toContain("system prompt 1.5k");
    expect(text).toContain("tools (8) 2.5k");
    expect(text).toContain("conversation 12k (12 messages)");
    expect(text).toContain("compacts at ~23k (75% of window)");
  });

  it("fits every line on one row, even on a narrow terminal", () => {
    for (const l of strip(contextView(base, 40)).split("\n"))
      expect(l.length).toBeLessThanOrEqual(39);
  });

  it("says so when no model is selected", () => {
    const text = strip(contextView({ ...base, model: "(none)", contextWindow: 0, compactTarget: 0 }, 80));
    expect(text).toContain("no model selected");
    expect(text).not.toContain("compacts at");
  });
});

describe("theme", () => {
  it("picks the colour depth from the terminal environment", () => {
    expect(colorDepth({}, false)).toBe("none");
    expect(colorDepth({ COLORTERM: "truecolor" }, true)).toBe("truecolor");
    expect(colorDepth({ WT_SESSION: "1" }, true)).toBe("truecolor"); // Windows Terminal
    expect(colorDepth({ TERM: "xterm-256color" }, true)).toBe("256");
    expect(colorDepth({ TERM: "xterm" }, true)).toBe("16");
  });

  it("paints the accent at each depth and never when colour is off", () => {
    expect(makeAccent("honey", "truecolor")("x")).toBe("\x1b[38;2;255;176;0mx\x1b[39m");
    expect(makeAccent("orange", "256")("x")).toBe("\x1b[38;5;208mx\x1b[39m");
    expect(makeAccent("honey", "none")("x")).toBe("x");
  });

  it("has two greys: normal text and muted, with no grey for normal text on 16 colours", () => {
    expect(makeGrey("muted", "truecolor")("x")).toBe("[38;2;126;126;126mx[39m");
    expect(makeGrey("muted", "256")("x")).toBe("[38;5;244mx[39m");
    expect(makeGrey("muted", "16")("x")).toBe("[90mx[39m");
    expect(makeGrey("muted", "none")("x")).toBe("x");
    expect(greyCode("text", "truecolor")).toBe("[38;2;188;188;188m");
    expect(greyCode("text", "16")).toBe("");
  });

  it("tints output grey and returns to grey after every coloured span", () => {
    const g = "<g>";
    expect(tintText("hi", g)).toBe("<g>hi[39m");
    expect(tintText("a [33my[39m b", g)).toBe("<g>a [33my[39m<g> b[39m");
    expect(tintText("a[0mb[mc", g)).toBe("<g>a[0m<g>b[m<g>c[39m");
    expect(tintText("hi", "")).toBe("hi");
    expect(tintText("", g)).toBe("");
  });

  it("uses the bee emoji where the terminal can draw it, and ◆ on the legacy Windows console", () => {
    expect(supportsEmoji({}, "linux")).toBe(true);
    expect(supportsEmoji({ WT_SESSION: "1" }, "win32")).toBe(true); // Windows Terminal
    expect(supportsEmoji({}, "win32")).toBe(false); // conhost
    expect(beeMark(true)).toBe("🐝");
    expect(strip(beeMark(false))).toBe("◆");
  });

  it("puts the bee in the welcome box without breaking its width", () => {
    const b = banner({
      version: "0.1.0",
      workspace: "/srv/app",
      model: "auto",
      routing: { privacy: "local-only", budget: "low", latency: "normal" },
      width: 90,
    }).split("\n");
    const rows = b.slice(0, -1); // last line is the hint under the box
    expect(new Set(rows.map(visibleLength)).size).toBe(1); // every box row is the same width
    expect(strip(rows[1]!)).toMatch(/(🐝|◆) bee v0\.1\.0/);
    expect(strip(rows[1]!)).toContain(HONEYCOMB[0]);
  });

  it("drops the honeycomb when the terminal is too narrow for it", () => {
    const b = banner({ version: "0.1.0", workspace: "/srv/app", model: "claude-sonnet", width: 40 });
    expect(strip(b)).not.toContain("\\__/");
    for (const l of b.split("\n").slice(0, -1)) expect(visibleLength(l)).toBeLessThanOrEqual(40);
  });
});
