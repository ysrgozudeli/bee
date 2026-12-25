import { describe, expect, it } from "vitest";
import { defaultShell, gitBashCandidates } from "../src/tools/shell.js";

const GIT_BASH = String.raw`C:\Program Files\Git\bin\bash.exe`;

describe("default shell", () => {
  it("keeps the platform default outside Windows", () => {
    expect(defaultShell("linux", {}, () => true)).toBe(true);
    expect(defaultShell("darwin", {}, () => true)).toBe(true);
  });

  it("uses Git Bash on Windows when it is installed", () => {
    const env = { ProgramFiles: String.raw`C:\Program Files` };
    expect(defaultShell("win32", env, (f) => f === GIT_BASH)).toBe(GIT_BASH);
  });

  it("falls back to cmd.exe (the platform default) without Git Bash", () => {
    expect(defaultShell("win32", { ProgramFiles: String.raw`C:\Program Files` }, () => false)).toBe(true);
  });

  it("finds Git from PATH first, wherever it is installed, and never WSL's bash", () => {
    const env = {
      Path: String.raw`C:\Windows\System32;D:\Tools\Git\cmd;C:\Users\me\AppData\Local\Programs\Git\mingw64\bin`,
      ProgramFiles: String.raw`C:\Program Files`,
      LOCALAPPDATA: String.raw`C:\Users\me\AppData\Local`,
    };
    const found = gitBashCandidates(env);
    expect(found[0]).toBe(String.raw`D:\Tools\Git\bin\bash.exe`);
    expect(found).toContain(GIT_BASH);
    // listed once, though it is reachable both from PATH and from LOCALAPPDATA
    expect(found.filter((f) => f.includes("AppData"))).toEqual([
      String.raw`C:\Users\me\AppData\Local\Programs\Git\bin\bash.exe`,
    ]);
    expect(found.some((f) => /system32/i.test(f))).toBe(false);
  });
});
