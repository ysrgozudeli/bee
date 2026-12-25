import pc from "picocolors";
import { fitToWidth, type ScreenStream } from "./screen.js";
import { accent, muted } from "./theme.js";

export interface PickItem {
  value: string;
  label: string;
  /** Dim text after the label, e.g. "anthropic · cloud · 1M ctx · up". */
  detail?: string;
  /** Marked with ● (the current choice). */
  current?: boolean;
}

export interface Key {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  /** The raw bytes the terminal sent. */
  sequence?: string;
}
export type KeyHandler = (s: string | undefined, key: Key | undefined) => void;

/** Takes over the keyboard until the returned function is called (`SlashMenu.capture`). */
export type CaptureKeys = (handler: KeyHandler) => () => void;

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const HINT = "↑↓ move · enter select · esc cancel";

/** The picker's rows: a title, one row per item (highlight on `selected`), a key hint. */
export function renderPicker(
  title: string,
  items: readonly PickItem[],
  selected: number,
  width: number,
): string[] {
  const labelWidth = Math.max(...items.map((i) => i.label.length));
  const rows = items.map((item, i) => {
    const mark = item.current ? "●" : "○";
    const label = item.label.padEnd(labelWidth);
    const detail = item.detail ? `  ${muted(item.detail)}` : "";
    const row =
      i === selected
        ? `${accent("❯")} ${accent(mark)} ${pc.bold(accent(label))}${detail}`
        : `  ${muted(mark)} ${label}${detail}`;
    return fitToWidth(row, width - 1);
  });
  return [pc.bold(title), ...rows, muted(fitToWidth(HINT, width - 1))];
}

/** ↑/↓ move the highlight and wrap around; Home/End jump to the ends. */
export function moveSelection(selected: number, count: number, key: string | undefined): number {
  switch (key) {
    case "up":
      return (selected - 1 + count) % count;
    case "down":
      return (selected + 1) % count;
    case "home":
      return 0;
    case "end":
      return count - 1;
    default:
      return selected;
  }
}

/**
 * Shows a list under the cursor and resolves with the chosen value, or undefined on Esc / Ctrl+C. The list
 * is erased afterwards, so the caller prints the outcome in its place.
 */
export function pick(opts: {
  title: string;
  items: readonly PickItem[];
  capture: CaptureKeys;
  out: ScreenStream;
  width: () => number;
}): Promise<string | undefined> {
  const { items, out } = opts;
  if (items.length === 0) return Promise.resolve(undefined);
  let selected = Math.max(
    0,
    items.findIndex((i) => i.current),
  );
  let drawn = 0;
  const draw = () => {
    const lines = renderPicker(opts.title, items, selected, opts.width());
    out.write((drawn ? `\x1b[${drawn}A\r\x1b[J` : HIDE_CURSOR) + lines.join("\r\n") + "\r\n");
    drawn = lines.length;
  };
  return new Promise((resolve) => {
    const finish = (value: string | undefined) => {
      release();
      out.write(`\x1b[${drawn}A\r\x1b[J${SHOW_CURSOR}`);
      resolve(value);
    };
    const release = opts.capture((_s, key) => {
      const name = key?.name;
      if (name === "escape" || (key?.ctrl && name === "c")) return finish(undefined);
      if (name === "return" || name === "enter") return finish(items[selected]!.value);
      const next = moveSelection(selected, items.length, name);
      if (next !== selected) {
        selected = next;
        draw();
      }
    });
    draw();
  });
}
