import pc from "picocolors";

export const ACCENTS = ["honey", "orange", "yellow"] as const;
export type AccentName = (typeof ACCENTS)[number];

/** Each accent as truecolor RGB, the nearest xterm-256 index, and the 16-colour fallback. */
const PALETTE: Record<AccentName, { rgb: [number, number, number]; x256: number }> = {
  honey: { rgb: [255, 176, 0], x256: 214 }, // #FFB000
  orange: { rgb: [255, 135, 0], x256: 208 }, // #FF8700
  yellow: { rgb: [255, 215, 0], x256: 220 }, // #FFD700
};

export type ColorDepth = "none" | "16" | "256" | "truecolor";

/** What the terminal can show. Conservative: unknown terminals get the 16 basic colours. */
export function colorDepth(env: NodeJS.ProcessEnv = process.env, colors = pc.isColorSupported): ColorDepth {
  if (!colors) return "none";
  const ct = (env.COLORTERM ?? "").toLowerCase();
  if (ct === "truecolor" || ct === "24bit") return "truecolor";
  // Windows Terminal, VS Code, iTerm2 and WezTerm all render 24-bit colour.
  if (env.WT_SESSION || ["vscode", "iTerm.app", "WezTerm"].includes(env.TERM_PROGRAM ?? ""))
    return "truecolor";
  if ((env.TERM ?? "").includes("256")) return "256";
  return "16";
}

type Paint = (s: string) => string;

export function makeAccent(name: AccentName, depth: ColorDepth): Paint {
  const p = PALETTE[name];
  switch (depth) {
    case "none":
      return (s) => s;
    case "16":
      return pc.yellow;
    case "256":
      return (s) => `\x1b[38;5;${p.x256}m${s}\x1b[39m`;
    case "truecolor":
      return (s) => `\x1b[38;2;${p.rgb.join(";")}m${s}\x1b[39m`;
  }
}

/**
 * The UI accent: the bee, the prompt, the spinner, headings. Semantic colours (red errors, yellow warnings,
 * green success) stay as they are, so the accent never changes what a line means.
 */
export let accent: Paint = makeAccent("honey", colorDepth());

export function setAccent(name: AccentName, depth: ColorDepth = colorDepth()): void {
  accent = makeAccent(name, depth);
}

// ---- text greys ----------------------------------------------------------------------------------------

/** Two greys instead of pure white: `text` for normal output, `muted` for hints, metadata and frames. */
const GREYS = {
  text: { rgb: [188, 188, 188], x256: 250 }, // #BCBCBC
  muted: { rgb: [126, 126, 126], x256: 244 }, // #7E7E7E
} as const;
export type GreyName = keyof typeof GREYS;

/** The SGR sequence that switches to a grey, or "" where the terminal can't show one. */
export function greyCode(name: GreyName, depth: ColorDepth): string {
  const g = GREYS[name];
  switch (depth) {
    case "none":
      return "";
    case "16":
      return name === "muted" ? "\x1b[90m" : ""; // bright black; normal text keeps the terminal default
    case "256":
      return `\x1b[38;5;${g.x256}m`;
    case "truecolor":
      return `\x1b[38;2;${g.rgb.join(";")}m`;
  }
}

export function makeGrey(name: GreyName, depth: ColorDepth): Paint {
  const open = greyCode(name, depth);
  return open ? (s) => `${open}${s}\x1b[39m` : (s) => s;
}

/** Faded text: hints, paths, timings, box frames. Replaces `pc.dim` so the two greys stay consistent. */
export const muted: Paint = makeGrey("muted", colorDepth());

/**
 * Paints a chunk of terminal output in the normal-text grey. Every colour reset inside it (a coloured
 * span closing with 39m, or a full reset) switches back to the grey, and the chunk ends on the default
 * colour, so nothing leaks past a write even if the process dies mid-turn.
 */
export function tintText(chunk: string, open: string): string {
  if (!open || chunk === "") return chunk;
  // eslint-disable-next-line no-control-regex
  return open + chunk.replace(/\x1b\[(?:39|0)?m/g, (m) => m + open) + "\x1b[39m";
}

/** Makes everything written to `stream` use the normal-text grey instead of the terminal's white. */
export function installTextColor(
  stream: NodeJS.WriteStream = process.stdout,
  depth: ColorDepth = colorDepth(),
): void {
  const open = greyCode("text", depth);
  if (!open || !stream.isTTY) return;
  const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
  stream.write = ((chunk: unknown, ...rest: unknown[]) =>
    write(typeof chunk === "string" ? tintText(chunk, open) : chunk, ...rest)) as typeof stream.write;
}

/** Whether the terminal can draw emoji. The legacy Windows console (conhost) shows them as boxes. */
export function supportsEmoji(env: NodeJS.ProcessEnv = process.env, platform = process.platform): boolean {
  if (platform !== "win32") return true;
  return Boolean(env.WT_SESSION) || ["vscode", "WezTerm"].includes(env.TERM_PROGRAM ?? "");
}

/** The bee mark: 🐝 (two columns wide, like its two UTF-16 units), or an accented ◆ where emoji can't render. */
export function beeMark(emoji = supportsEmoji()): string {
  return emoji ? "🐝" : accent("◆");
}
