import { existsSync } from "node:fs";
import path from "node:path";

/**
 * The shell `run_command` uses when `agent.shell` is not configured.
 *
 * Models write bash: `ls`, `grep`, `&&` chains, `$VAR`. On Windows the platform default is cmd.exe, where
 * much of that fails or means something else, so bee looks for Git Bash (Git for Windows) and uses it when
 * found. WSL's `C:\Windows\System32\bash.exe` is never picked: it runs in Linux, where the workspace's
 * Windows paths don't exist. Elsewhere the platform default (/bin/sh) is fine.
 *
 * Returns a shell path, or `true` for the platform default.
 */
export function defaultShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = existsSync,
): string | true {
  if (platform !== "win32") return true;
  return gitBashCandidates(env).find(exists) ?? true;
}

/** Where Git for Windows' bash.exe may be, most specific first. */
export function gitBashCandidates(env: NodeJS.ProcessEnv): string[] {
  const win = path.win32;
  const roots: string[] = [];
  // From git on PATH: ...\Git\cmd, ...\Git\bin or ...\Git\mingw64\bin → ...\Git
  for (const dir of (env.PATH ?? env.Path ?? "").split(";")) {
    const m = /^(.*\\git)\\(?:cmd|bin|mingw64\\bin|usr\\bin)\\?$/i.exec(dir.trim());
    if (m) roots.push(m[1]!);
  }
  for (const base of [env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432]) {
    if (base) roots.push(win.join(base, "Git"));
  }
  if (env.LOCALAPPDATA) roots.push(win.join(env.LOCALAPPDATA, "Programs", "Git"));
  // bin\bash.exe is Git's launcher: it puts the Unix tools (ls, grep, sed) on PATH.
  const seen = new Set<string>();
  return roots
    .map((r) => win.join(r, "bin", "bash.exe"))
    .filter((f) => !seen.has(f.toLowerCase()) && seen.add(f.toLowerCase()));
}
