import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSystemPrompt,
  describeGit,
  describeShell,
  instructionFiles,
} from "../src/agent/system-prompt.js";
import { tempDir } from "./helpers.js";

describe("describeShell", () => {
  it("reports the platform default when no shell is configured", () => {
    expect(describeShell(true, "win32")).toMatch(/^cmd\.exe \(cmd syntax/);
    expect(describeShell(true, "linux")).toMatch(/^\/bin\/sh \(POSIX/);
  });

  it("recognises PowerShell and bash by file name", () => {
    expect(describeShell("powershell.exe")).toContain("Windows PowerShell 5 syntax");
    expect(describeShell(String.raw`C:\Program Files\PowerShell\7\pwsh.exe`)).toContain("(PowerShell syntax");
    expect(describeShell(String.raw`C:\Program Files\Git\bin\bash.exe`)).toContain("POSIX");
  });
});

describe("describeGit", () => {
  it("reads the branch from .git/HEAD", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, ".git"));
    writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/feature/x\n");
    expect(describeGit(dir)).toBe("repository, branch feature/x");
  });

  it("handles a detached HEAD and a worktree's .git file", () => {
    const dir = tempDir();
    const real = path.join(dir, "real-git");
    mkdirSync(real);
    writeFileSync(path.join(real, "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
    writeFileSync(path.join(dir, ".git"), "gitdir: real-git\n");
    expect(describeGit(dir)).toBe("repository, detached HEAD at 0123456");
  });

  it("says when there is no repository", () => {
    expect(describeGit(tempDir())).toBe("not a git repository");
  });
});

describe("buildSystemPrompt", () => {
  it("says when AGENTS.md was cut", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "AGENTS.md"), "x".repeat(25_000));
    const prompt = buildSystemPrompt({ workspace: dir, textToolMode: false, tools: [] });
    expect(prompt).toContain("[AGENTS.md was cut at 20000 characters; read the file for the rest]");
  });
});

describe("instruction files", () => {
  it("reads CLAUDE.md when there is no AGENTS.md", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "CLAUDE.md"), "claude rule");
    const prompt = buildSystemPrompt({ workspace: dir, textToolMode: false, tools: [] });
    expect(prompt).toContain("# Project instructions (CLAUDE.md)\nclaude rule");
    expect(instructionFiles(dir)).toEqual(["CLAUDE.md"]);
  });

  it("prefers AGENTS.md over CLAUDE.md, and reads BEE.md in addition", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "AGENTS.md"), "agents rule");
    writeFileSync(path.join(dir, "CLAUDE.md"), "claude rule");
    writeFileSync(path.join(dir, "BEE.md"), "bee rule");
    const prompt = buildSystemPrompt({ workspace: dir, textToolMode: false, tools: [] });
    expect(instructionFiles(dir)).toEqual(["AGENTS.md", "BEE.md"]);
    expect(prompt).toContain("agents rule");
    expect(prompt).toContain("bee rule");
    expect(prompt).not.toContain("claude rule");
  });
});
