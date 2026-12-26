import type { Interface } from "node:readline/promises";
import { matchCommands, renderMenu } from "./commands.js";
import { moveSelection, type Key, type KeyHandler } from "./picker.js";
import type { ScreenStream } from "./screen.js";

type KeyListener = KeyHandler;

const CTRL_W = { name: "w", ctrl: true, meta: false, shift: false, sequence: "\x17" };
/** readline's own undo key (Ctrl+-). */
const UNDO = { name: "-", ctrl: true, meta: false, shift: false, sequence: "\x1f" };

/**
 * Editor-style keys readline doesn't know, translated to the readline key that does the same thing:
 * Ctrl+Backspace → delete word (Ctrl+W), and on Windows Ctrl+Z → undo. On Unix Ctrl+Z keeps its usual
 * meaning (suspend); undo there is Ctrl+-. Redo is readline's Ctrl+6 everywhere: terminals send the same
 * byte for Ctrl+Shift+Z as for Ctrl+Z, so it cannot be told apart.
 */
export function translateKey(key: Key | undefined, platform: NodeJS.Platform = process.platform): Key | undefined {
  if (isCtrlBackspace(key, platform)) return CTRL_W;
  if (platform === "win32" && key?.ctrl && !key.meta && key.name === "z") return UNDO;
  return undefined;
}

/**
 * Ctrl+Backspace, which Node's readline parses as a plain backspace (it never sets `ctrl` for it). Terminals
 * tell the two apart only by byte: on Windows (Node reads console key events) Backspace is 0x08 and
 * Ctrl+Backspace 0x7f; Unix terminals use the reverse (Backspace 0x7f, Ctrl+Backspace 0x08).
 */
export function isCtrlBackspace(key: Key | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (key?.name !== "backspace" || key.meta) return false;
  return key.sequence === (platform === "win32" ? "\x7f" : "\b");
}

/** Keys readline uses to walk the prompt history: ↑/↓, and Ctrl+P/Ctrl+N. */
function isHistoryKey(key: Key | undefined): boolean {
  if (!key || key.meta || key.shift) return false;
  if (key.name === "up" || key.name === "down") return !key.ctrl;
  return !!key.ctrl && (key.name === "p" || key.name === "n");
}

/**
 * Shows the matching slash commands under the prompt while the line starts with "/", and lets ↑/↓ pick one.
 *
 * Keys reach the menu *before* readline: the constructor takes readline's own keypress listener off the
 * input stream and puts a wrapper in its place. While the menu is open the wrapper keeps ↑/↓ (move the
 * highlight; the top match starts highlighted), Tab/Enter (accept the highlighted entry) and Esc (hide, so
 * Enter submits the typed text as is). A line recalled from history never opens the menu, so ↑/↓ keep
 * walking history past slash commands; editing the line opens it again. Every other key, and every key
 * while the menu is closed, goes to readline unchanged, so history and all editing shortcuts keep working.
 *
 * Drawing is relative to the cursor: move down, write, move back up and to the same column. Lines are cut to
 * the terminal width so the row count is exact.
 */
export class SlashMenu {
  /** Only true while the REPL is waiting for a prompt (not during a turn or a permission question). */
  active = false;
  /**
   * Shift+Tab at the prompt (cycles the permission mode). The key never reaches readline. Afterwards the
   * menu draws itself again, since redrawing the prompt line clears the rows below it.
   */
  onShiftTab: (() => void) | undefined;
  private drawn = 0;
  private hidden = false;
  /**
   * The line was brought back by history (↑/↓ reached readline), not typed. A recalled "/context" must not
   * open the menu, or the next ↑/↓ would move inside the menu and history browsing would get stuck there.
   * The menu stays shut while the line still equals the recalled text, as in Claude Code (suggestions are
   * suppressed while browsing history and the entry is unedited).
   */
  private recalledText: string | undefined;
  /** Highlighted entry; the top one by default, so Enter runs the best match. */
  private selected = 0;
  /** While set, every key goes here and nothing reaches readline (a picker is open). */
  private captured: KeyListener | undefined;
  private readonly forward: KeyListener[];
  private readonly wrapper: KeyListener;

  constructor(
    private readonly rl: Interface,
    private readonly input: NodeJS.EventEmitter,
    private readonly out: ScreenStream,
    private readonly width: () => number,
  ) {
    this.forward = input.listeners("keypress") as KeyListener[];
    for (const l of this.forward) input.removeListener("keypress", l);
    this.wrapper = (s, key) => this.onKey(s, key);
    input.on("keypress", this.wrapper);
    // readline removes its own listener on close; ours must go too, or keys would reach a closed interface.
    (rl as unknown as NodeJS.EventEmitter).once("close", () =>
      input.removeListener("keypress", this.wrapper),
    );
  }

  /** Send every key to `handler` (and none to readline) until the returned function is called. */
  capture(handler: KeyListener): () => void {
    this.captured = handler;
    return () => {
      if (this.captured === handler) this.captured = undefined;
    };
  }

  /** Call when the prompt is done (line submitted or aborted). */
  close(): void {
    this.active = false;
    this.hidden = false;
    this.recalledText = undefined;
    this.selected = 0;
  }

  /** The line is a history entry the user has not edited. */
  private get recalled(): boolean {
    return this.recalledText !== undefined && this.rl.line === this.recalledText;
  }

  private get open(): boolean {
    return (
      this.active &&
      !this.hidden &&
      !this.recalled &&
      this.rl.line.startsWith("/") && matchCommands(this.rl.line).length > 0
    );
  }

  private onKey(s: string | undefined, key: Parameters<KeyListener>[1]): void {
    if (this.captured) return this.captured(s, key);
    if (key?.name === "tab" && key.shift) {
      if (this.active && this.onShiftTab) {
        this.onShiftTab();
        this.drawn = 0;
        this.redraw();
      }
      return; // readline would treat it as Tab (completion)
    }
    if (this.open && this.handleMenuKey(s, key)) return;
    const submitting = key?.name === "return" || key?.name === "enter";
    const translated = translateKey(key);
    if (translated) [s, key] = [translated.sequence, translated];
    for (const l of this.forward) l(s, key);
    if (!this.active) return;
    if (isHistoryKey(key)) this.recalledText = this.rl.line;
    if (submitting) {
      // readline has already moved to the next row, which is the menu's first row: wipe from here down.
      if (this.drawn) this.out.write("\r\x1b[J");
      this.drawn = 0;
      this.selected = 0;
      return;
    }
    if (!this.rl.line.startsWith("/")) this.hidden = false;
    this.selected = 0; // the text changed, so the matches did too
    this.redraw();
  }

  /** Returns true when the key was used by the menu and must not reach readline. */
  private handleMenuKey(s: string | undefined, key: Parameters<KeyListener>[1]): boolean {
    const matches = matchCommands(this.rl.line).slice(0, 12);
    switch (key?.name) {
      // The top match is highlighted from the start; ↑/↓ move within the list and wrap around. To submit
      // exactly what was typed, close the menu with Esc first.
      case "down":
      case "up":
        this.selected = moveSelection(this.selected, matches.length, key.name);
        this.redraw();
        return true;
      case "escape":
        this.hidden = true;
        this.selected = 0;
        this.redraw();
        return true;
      case "tab": {
        const pick = matches[this.selected];
        if (!pick) return false;
        this.replaceLine(`${pick.name} `);
        return true;
      }
      case "return":
      case "enter": {
        const pick = matches[this.selected];
        if (!pick) return false;
        if (pick.args && !pick.args.startsWith("[")) {
          // It needs an argument: fill it in and let the user type the rest. (An optional "[arg]" runs.)
          this.replaceLine(`${pick.name} `);
          return true;
        }
        this.setLine(pick.name);
        this.selected = 0;
        for (const l of this.forward) l(s, key); // submit it
        if (this.drawn) this.out.write("\r\x1b[J");
        this.drawn = 0;
        return true;
      }
      default:
        return false;
    }
  }

  private setLine(text: string): void {
    this.rl.write(null, { ctrl: true, name: "e" }); // end of line
    this.rl.write(null, { ctrl: true, name: "u" }); // delete to start
    this.rl.write(text);
  }

  private replaceLine(text: string): void {
    this.setLine(text);
    this.selected = 0;
    this.redraw();
  }

  private redraw(): void {
    const line = this.rl.line;
    const lines = line.startsWith("/") && !this.hidden && !this.recalled ? renderMenu(line, this.width(), this.selected) : [];
    if (lines.length === 0 && this.drawn === 0) return;
    const col = this.rl.getCursorPos().cols + 1;
    const body = lines.length
      ? "\r\n\x1b[J" + lines.join("\r\n") + `\x1b[${lines.length}A`
      : "\x1b[1B\r\x1b[J\x1b[1A";
    this.out.write(body + `\x1b[${col}G`);
    this.drawn = lines.length;
  }
}
