import { appendFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sessionChoice, timeAgo, transcriptReplay } from "../src/cli/render.js";
import type { Message } from "../src/llm/types.js";
import { encodeWorkspace, projectDir, readSession, SessionStore } from "../src/session-store.js";
import { ToolOutputStore } from "../src/tool-output-store.js";
import { tempDir } from "./helpers.js";

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

const user = (content: string): Message => ({ role: "user", content });
const answer = (content: string, tools = 0): Message => ({
  role: "assistant",
  content,
  toolCalls: Array.from({ length: tools }, (_, i) => ({ id: `c${i}`, name: "read_file", arguments: {} })),
});

describe("workspace folders", () => {
  it("encodes a path like Claude Code does", () => {
    if (process.platform === "win32") {
      expect(encodeWorkspace("D:\\STARTUP\\bee")).toBe("D--STARTUP-bee");
      expect(encodeWorkspace("d:\\STARTUP\\bee\\")).toBe("D--STARTUP-bee");
    } else {
      expect(encodeWorkspace("/home/me/bee")).toBe("-home-me-bee");
      expect(encodeWorkspace("/home/me/bee/")).toBe("-home-me-bee");
    }
  });

  it("gives each workspace its own folder under projects/", () => {
    const home = tempDir();
    const a = projectDir(home, path.join(home, "a"));
    const b = projectDir(home, path.join(home, "b"));
    expect(a).not.toBe(b);
    expect(path.dirname(a)).toBe(path.join(home, "projects"));
  });
});

describe("SessionStore", () => {
  it("writes nothing for an empty session", () => {
    const home = tempDir();
    const store = new SessionStore(home, path.join(home, "ws"));
    expect(store.save([])).toBe(true);
    expect(store.list()).toEqual([]);
  });

  it("appends new messages and reads them back", () => {
    const home = tempDir();
    const store = new SessionStore(home, path.join(home, "ws"));
    const msgs: Message[] = [user("fix the typo"), answer("done")];
    store.save(msgs);
    msgs.push(user("thanks"), answer("np"));
    store.save(msgs);
    const lines = readFileSync(store.file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(5); // meta + 4 messages, the first two written once
    const saved = store.load(store.id)!;
    expect(saved.messages).toEqual(msgs);
    expect(saved.title).toBe("fix the typo");
  });

  it("appends the edited history instead of rewriting the file when it was edited in place", () => {
    const home = tempDir();
    const store = new SessionStore(home, path.join(home, "ws"));
    store.save([user("a"), answer("b"), user("c"), answer("d")]);
    store.save([user("a"), answer("[elided]"), user("c"), answer("d")]);
    const saved = store.load(store.id)!;
    expect(saved.messages.map((m) => m.content)).toEqual(["a", "[elided]", "c", "d"]);
    // The original is still on disk, and a repair is not shown as a compaction.
    expect(readFileSync(store.file, "utf8")).toContain('"content":"b"');
    expect(saved.compactions).toBe(0);
    expect(saved.messageCount).toBe(4);
  });

  it("does not save system messages", () => {
    const home = tempDir();
    const store = new SessionStore(home, path.join(home, "ws"));
    store.save([{ role: "system", content: "sys" }, user("hi")]);
    expect(store.load(store.id)!.messages).toEqual([user("hi")]);
  });

  it("lists only this folder's sessions, newest first, and finds the latest other one", () => {
    const home = tempDir();
    const ws = path.join(home, "ws");
    const store = new SessionStore(home, ws);
    store.save([user("first task")]);
    const firstFile = store.file;
    utimesSync(firstFile, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    store.startNew();
    store.save([user("second task")]);
    new SessionStore(home, path.join(home, "other")).save([user("elsewhere")]);

    expect(store.list().map((s) => s.title)).toEqual(["second task", "first task"]);
    expect(store.latest()?.title).toBe("first task"); // the current session is skipped
    expect(new SessionStore(home, ws).latest()?.title).toBe("second task");
  });

  it("continues a resumed session in its own file", () => {
    const home = tempDir();
    const ws = path.join(home, "ws");
    const first = new SessionStore(home, ws);
    first.save([user("hello"), answer("hi")]);

    const next = new SessionStore(home, ws);
    const saved = next.latest()!;
    next.adopt(saved);
    expect(next.file).toBe(first.file);
    next.save([...saved.messages, user("more"), answer("sure")]);
    expect(next.load(saved.id)!.messageCount).toBe(4);
    expect(next.list()).toHaveLength(1);
  });

  it("loads by unique id prefix", () => {
    const home = tempDir();
    const store = new SessionStore(home, path.join(home, "ws"));
    store.save([user("x")]);
    expect(store.load(store.id.slice(0, -3))?.id).toBe(store.id);
    expect(store.load("nope")).toBeUndefined();
  });

  it("skips a corrupt line instead of losing the session", () => {
    const home = tempDir();
    const store = new SessionStore(home, path.join(home, "ws"));
    store.save([user("keep me")]);
    appendFileSync(store.file, '{"type":"message","mess');
    expect(readSession(store.file)?.messages).toEqual([user("keep me")]);
  });
});

describe("resume rendering", () => {
  it("formats ages", () => {
    const now = new Date("2026-12-24T12:00:00Z");
    expect(timeAgo(new Date("2026-12-24T11:59:30Z"), now)).toBe("just now");
    expect(timeAgo(new Date("2026-12-24T11:55:00Z"), now)).toBe("5m ago");
    expect(timeAgo(new Date("2026-12-24T09:00:00Z"), now)).toBe("3h ago");
    expect(timeAgo(new Date("2026-12-22T12:00:00Z"), now)).toBe("2d ago");
    expect(timeAgo(new Date("2026-10-01T12:00:00Z"), now)).toBe("2026-10-01");
  });

  it("shows a session as title, age and size, cutting long titles", () => {
    const c = sessionChoice(
      { id: "s1", title: "x".repeat(80), updatedAt: new Date(), messageCount: 1 },
      { titleWidth: 20 },
    );
    expect(c.label).toHaveLength(20);
    expect(c.label.endsWith("…")).toBe(true);
    expect(c.detail).toBe("just now · 1 message");
  });

  it("replays prompts and answers, collapsing tool steps", () => {
    const text = strip(
      transcriptReplay([
        user("read it"),
        answer("", 2),
        { role: "tool", toolCallId: "c0", toolName: "read_file", content: "file body", isError: false },
        answer("it says hi"),
      ]),
    );
    expect(text).toContain("❯ read it");
    expect(text).toContain("2 tool calls");
    expect(text).toContain("it says hi");
    expect(text).not.toContain("file body");
  });

  it("shows only the last exchanges", () => {
    const msgs = Array.from({ length: 5 }, (_, i) => [user(`p${i}`), answer(`a${i}`)]).flat();
    const text = strip(transcriptReplay(msgs, 2));
    expect(text).toContain("3 earlier exchange(s) not shown");
    expect(text).not.toContain("p2");
    expect(text).toContain("p4");
  });
});

describe("ToolOutputStore", () => {
  it("saves outputs under the folder, returns a forward-slash path, and removes old ones", () => {
    const dir = path.join(tempDir(), "tool-output");
    mkdirSync(dir, { recursive: true });
    const stale = path.join(dir, "old.txt");
    writeFileSync(stale, "old");
    const monthAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    utimesSync(stale, monthAgo, monthAgo);

    const store = new ToolOutputStore(dir);
    const file = store.save("full output", { id: "call/1:x", name: "run_command" });
    expect(file).toBeDefined();
    expect(file).not.toContain("\\");
    expect(path.basename(file!)).toMatch(/^\d+-run_command-call1x\.txt$/);
    expect(readFileSync(file!, "utf8")).toBe("full output");
    expect(existsSync(stale)).toBe(false);
  });

  it("returns undefined when it cannot save", () => {
    const blocker = path.join(tempDir(), "a-file");
    writeFileSync(blocker, "");
    expect(new ToolOutputStore(path.join(blocker, "sub")).save("x", { id: "1", name: "t" })).toBeUndefined();
  });
});
