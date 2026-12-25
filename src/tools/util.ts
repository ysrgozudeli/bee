import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_IGNORES } from "./workspace.js";

/** Keep the head and tail of long output; the middle of a log is rarely what matters. */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  return `${text.slice(0, head)}\n\n[... ${text.length - maxChars} characters truncated ...]\n\n${text.slice(-tail)}`;
}

/** Depth-first walk yielding file paths, skipping ignored directories. A file path yields just that file. */
export async function* walkFiles(dir: string, signal?: AbortSignal): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    if (await stat(dir).then((s) => s.isFile(), () => false)) yield dir;
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (signal?.aborted) return;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!DEFAULT_IGNORES.has(e.name)) yield* walkFiles(full, signal);
    } else if (e.isFile()) {
      yield full;
    }
  }
}

/** Minimal glob → RegExp: supports **, *, ?, {a,b}. Matching is against forward-slash relative paths. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end === -1) re += "\\{";
      else {
        re += `(?:${glob
          .slice(i + 1, end)
          .split(",")
          .map(escape)
          .join("|")})`;
        i = end;
      }
    } else re += escape(c);
  }
  return new RegExp(`^${re}$`, process.platform === "win32" ? "i" : "");
}

const escape = (s: string) => s.replace(/[.+^$()|[\]\\]/g, "\\$&");

export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}
