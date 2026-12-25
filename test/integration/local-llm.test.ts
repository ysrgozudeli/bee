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
