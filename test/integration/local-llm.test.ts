import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSession, type Session } from "../../src/session.js";
import { tempDir } from "../helpers.js";

/**
 * End-to-end: real config (~/.bee/config.json), real local models, real tools, temp workspace.
 * Each test is skipped automatically when no local/lan model is reachable.
 */
let session: Session;
let dir: string;
let anyLocalUp = false;

beforeAll(async () => {
  dir = tempDir();
  writeFileSync(
    path.join(dir, "calc.js"),
    "function average(xs) {\n  let s = 0;\n  for (let i = 0; i <= xs.length; i++) s += xs[i];\n  return s / xs.length;\n}\nmodule.exports = { average };\n",
  );
  writeFileSync(
    path.join(dir, "test.js"),
    'const assert = require("assert");\nassert.strictEqual(require("./calc").average([2, 4, 6]), 4);\nconsole.log("ok");\n',
  );
  session = await createSession({
    workspace: dir,
    permissionMode: "auto",
    routingDefaults: { privacy: "local-only" },
  });
  const status = await session.agent.refreshAvailability();
  anyLocalUp = session.models.some((m) => m.locality !== "cloud" && status.get(m.provider));
});

afterAll(async () => session?.close());

describe("local LLM end-to-end", () => {
  it("fixes a real bug and verifies it with the tests", async (ctx) => {
    if (!anyLocalUp) ctx.skip();
    const r = await session.agent.run(
      "test.js fails. Fix the bug in calc.js and run `node test.js` to verify.",
    );
    expect(r.stopReason).toBe("done");
    expect(readFileSync(path.join(dir, "calc.js"), "utf8")).toMatch(/i < xs\.length/);
    expect(
      r.modelsUsed.every((name) => session.models.find((m) => m.name === name)?.locality !== "cloud"),
    ).toBe(true);
  });
});

describe("context management with a real model", () => {
  it("reads a file it wrote again when a later question depends on it", async (ctx) => {
    if (!anyLocalUp) ctx.skip();
    session.agent.reset();
    // The value is chosen by the model, so it is in the file but not in the user's own words (which a
    // summary keeps).
    await session.agent.run(
      "Create retry.js exporting a function retry(fn, attempts) that calls fn up to `attempts` times and " +
        "waits between attempts. Put the wait in a constant DELAY_MS; pick a value between 1000 and 3000 " +
        "that is not a round number. Add JSDoc comments for the constant and the function, and validate " +
        "the arguments (throw a TypeError). Do not run it. Reply in one short sentence.",
    );
    const delay = /DELAY_MS\s*=\s*(\d+)/.exec(readFileSync(path.join(dir, "retry.js"), "utf8"))?.[1];
    expect(delay).toBeDefined();
    // More tool calls, so the write is no longer among the recent ones.
    await session.agent.run(
      "Create README.md with one sentence describing retry.js, then CHANGELOG.md with the line " +
        "'0.1.0 first version', then list the files in the folder.",
    );

    // Compaction clears old tool calls: the write_file call keeps no content.
    await session.agent.compact();
    const writes = session.agent.messages.flatMap((m) =>
      m.role === "assistant" ? m.toolCalls.filter((c) => c.name === "write_file") : [],
    );
    expect(
      writes.some((c) => String(c.arguments["path"]).endsWith("retry.js") && "content" in c.arguments),
    ).toBe(false);
    const stillKnown = JSON.stringify(session.agent.messages).includes(delay!);

    const reads: string[] = [];
    const off = session.agent.on((e) => {
      if (e.type === "tool_start" && ["read_file", "grep", "run_command"].includes(e.call.name))
        reads.push(e.call.name);
    });
    // An implicit question: it names neither the file nor the constant.
    const r = await session.agent.run("How long does it wait between tries?");
    off();
    expect(r.text).toContain(delay!);
    // When the value is gone from the conversation, the model must look it up instead of guessing.
    if (!stillKnown) expect(reads.length).toBeGreaterThan(0);
  });
});
