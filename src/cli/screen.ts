import { muted } from "./theme.js";

/** The bits of a write stream the screen needs; lets tests pass a fake TTY. */
export interface ScreenStream {
  write(s: string): unknown;
  isTTY?: boolean;
  columns?: number;
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
/** Carriage return + erase whole line. */
const CLEAR_LINE = "\r\x1b[2K";
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

export const visibleLength = (s: string): number => s.replace(ANSI, "").length;

/** Cut a (possibly colored) string to `max` visible characters, so a status line never wraps. */
export function fitToWidth(s: string, max: number): string {
  if (visibleLength(s) <= max) return s;
  let out = "";
  let seen = 0;
  for (let i = 0; i < s.length;) {
    ANSI.lastIndex = i;
    const m = ANSI.exec(s);
    if (m && m.index === i) {
      out += m[0];
      i += m[0].length;
      continue;
    }
    if (seen >= max - 1) break;
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    out += ch;
    i += ch.length;
    seen++;
  }
  return out + "…\x1b[0m";
}

/**
 * Owns the terminal while a turn runs: an append-only log plus one live status line at the bottom.
 *
 * Flicker-free by construction: the status line is redrawn in a single write (CR + erase + text), never
 * wider than the terminal (a wrapped status line is what leaves garbage behind), and the cursor is hidden
 * while it spins. On a non-TTY (pipes, CI) the status line is skipped entirely and only log lines appear.
 */
export class Screen {
  private label = "";
  private startedAt = 0;
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private paused = false;
  private readonly interval: number;
  readonly live: boolean;

  constructor(
    private readonly stream: ScreenStream = process.stdout,
    opts: { interval?: number; live?: boolean } = {},
  ) {
    this.live = opts.live ?? (stream.isTTY === true && !process.env.CI);
    this.interval = opts.interval ?? 80;
  }

  get width(): number {
    return Math.max(20, this.stream.columns ?? 80);
  }

  get spinning(): boolean {
    return this.timer !== undefined;
  }

  /** Print a line above the status line. */
  print(line = ""): void {
    if (this.spinning && !this.paused) {
      this.stream.write(CLEAR_LINE + line + "\n" + this.statusText());
    } else {
      this.stream.write(line + "\n");
    }
  }

  /** Start (or relabel) the status line; the elapsed timer restarts only on a fresh start. */
  status(label: string): void {
    this.label = label;
    if (!this.live) return;
    if (!this.timer) {
      this.startedAt = Date.now();
      this.frame = 0;
      this.stream.write(HIDE_CURSOR);
      this.timer = setInterval(() => this.tick(), this.interval);
      this.timer.unref?.();
    }
    if (!this.paused) this.stream.write(CLEAR_LINE + this.statusText());
  }

  /** Remove the status line and give the cursor back. */
  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    if (!this.paused) this.stream.write(CLEAR_LINE);
    this.paused = false;
    this.stream.write(SHOW_CURSOR);
  }

  /** Temporarily hand the terminal to something else (e.g. a permission question). */
  pause(): void {
    if (!this.spinning || this.paused) return;
    this.paused = true;
    this.stream.write(CLEAR_LINE + SHOW_CURSOR);
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.stream.write(HIDE_CURSOR + this.statusText());
  }

  private tick(): void {
    if (this.paused) return;
    this.frame = (this.frame + 1) % FRAMES.length;
    this.stream.write(CLEAR_LINE + this.statusText());
  }

  private statusText(): string {
    const secs = ((Date.now() - this.startedAt) / 1000).toFixed(1);
    const text = `${FRAMES[this.frame]!} ${this.label} ${muted(`${secs}s · ctrl+c to interrupt`)}`;
    return fitToWidth(text, this.width - 1);
  }
}

/** Make sure a crash or exit never leaves the user with an invisible cursor. */
export function restoreCursorOnExit(stream: ScreenStream = process.stdout): void {
  if (stream.isTTY) process.once("exit", () => stream.write(SHOW_CURSOR));
}
