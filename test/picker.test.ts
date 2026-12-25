import { describe, expect, it } from "vitest";
import { moveSelection, pick, renderPicker, type KeyHandler, type PickItem } from "../src/cli/picker.js";
import { visibleLength } from "../src/cli/screen.js";

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

const items: PickItem[] = [
  { value: "a", label: "claude-sonnet", detail: "anthropic · cloud · 1M ctx · up", current: true },
  { value: "b", label: "qwen3-4b", detail: "ollama · local · 16k ctx · down" },
  { value: "auto", label: "auto", detail: "router picks a model per turn" },
];

/** Runs `pick` with a fake keyboard; returns a function to press keys, the output and the result. */
function open() {
  let handler: KeyHandler | undefined;
  let out = "";
  const result = pick({
    title: "Select a model",
    items,
    capture: (h) => {
      handler = h;
      return () => (handler = undefined);
    },
    out: { write: (s: string) => (out += s) },
    width: () => 80,
  });
  const press = (name: string, ctrl = false) => handler?.(undefined, { name, ctrl });
  return { press, result, output: () => out, captured: () => handler !== undefined };
}

describe("model picker", () => {
  it("renders a title, one row per item with the current one marked, and a key hint", () => {
    const rows = renderPicker("Select a model", items, 1, 80).map(strip);
    expect(rows[0]).toBe("Select a model");
    expect(rows[1]).toMatch(/^ {2}● claude-sonnet {2}anthropic/);
    expect(rows[2]).toMatch(/^❯ ○ qwen3-4b/);
    expect(rows[3]).toMatch(/^ {2}○ auto/);
    expect(rows.at(-1)).toMatch(/enter select/);
  });

  it("never draws a row wider than the terminal", () => {
    for (const r of renderPicker("Select a model", items, 0, 30)) expect(visibleLength(r)).toBeLessThan(30);
  });

  it("moves with ↑/↓, wrapping around, and jumps with Home/End", () => {
    expect(moveSelection(0, 3, "down")).toBe(1);
    expect(moveSelection(2, 3, "down")).toBe(0);
    expect(moveSelection(0, 3, "up")).toBe(2);
    expect(moveSelection(1, 3, "end")).toBe(2);
    expect(moveSelection(2, 3, "home")).toBe(0);
    expect(moveSelection(1, 3, "x")).toBe(1);
  });

  it("starts on the current item and resolves with the highlighted one on Enter", async () => {
    const p = open();
    p.press("down");
    p.press("down");
    p.press("return");
    expect(await p.result).toBe("auto");
    expect(p.captured()).toBe(false); // keyboard handed back
    expect(p.output().endsWith("\x1b[?25h")).toBe(true); // cursor shown again
  });

  it("resolves undefined on Esc or Ctrl+C", async () => {
    const a = open();
    a.press("escape");
    expect(await a.result).toBeUndefined();
    const b = open();
    b.press("c", true);
    expect(await b.result).toBeUndefined();
  });

  it("redraws in place: moves up over the previous drawing before writing again", () => {
    const p = open();
    const first = p.output();
    p.press("down");
    const second = p.output().slice(first.length);
    expect(second.startsWith("\x1b[5A\r\x1b[J")).toBe(true); // title + 3 items + hint
    expect(strip(second)).toMatch(/❯ ○ qwen3-4b/);
  });
});
