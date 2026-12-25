import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  PermissionPolicy,
  type Answer,
  type PermissionMode,
  type Prompter,
} from "../src/permissions/policy.js";
import { defineTool, ok } from "../src/tools/types.js";

const net = defineTool({
  name: "web_fetch",
  description: "",
  kind: "network",
  schema: z.object({ url: z.string() }),
  approval: (a) => ({
    key: `web_fetch:${new URL(a.url).hostname}`,
    ...(a.url.includes("trusted") ? { preapproved: "allow-listed" } : {}),
  }),
  execute: async () => ok(""),
});

class ScriptedPrompter implements Prompter {
  asked = 0;
  constructor(private readonly answers: Answer[]) {}
  async ask(): Promise<Answer> {
    this.asked++;
    return this.answers.shift() ?? "no";
  }
}

const policy = (mode: PermissionMode, prompter?: Prompter) =>
  new PermissionPolicy({ mode, allowedCommands: [], deniedCommands: [] }, prompter);

describe("network tools in the permission policy", () => {
  it("ask in every interactive mode, including read-only and accept-edits", async () => {
    for (const mode of ["ask", "accept-edits", "read-only"] as const) {
      const p = new ScriptedPrompter(["yes"]);
      expect((await policy(mode, p).check(net, { url: "https://a.test/" })).allowed).toBe(true);
      expect(p.asked).toBe(1);
    }
  });

  it("run freely in auto mode and when pre-approved, and are denied without a prompter", async () => {
    expect((await policy("auto").check(net, { url: "https://a.test/" })).allowed).toBe(true);
    expect((await policy("ask").check(net, { url: "https://trusted.test/" })).reason).toBe("allow-listed");
    expect((await policy("ask").check(net, { url: "https://a.test/" })).allowed).toBe(false);
  });

  it("remember 'always' per approval key (one host), not for the whole tool", async () => {
    const p = new ScriptedPrompter(["always", "no"]);
    const pol = policy("ask", p);
    expect((await pol.check(net, { url: "https://a.test/1" })).allowed).toBe(true);
    expect((await pol.check(net, { url: "https://a.test/2" })).reason).toBe("allowed earlier this session");
    expect((await pol.check(net, { url: "https://b.test/" })).allowed).toBe(false);
    expect(p.asked).toBe(2);
  });
});

/** Waits for the human forever, unless the turn is interrupted (like the terminal prompter). */
class HangingPrompter implements Prompter {
  ask(req: { signal?: AbortSignal }): Promise<Answer> {
    return new Promise((_, reject) => req.signal?.addEventListener("abort", () => reject(req.signal?.reason)));
  }
}

describe("interrupting a permission question", () => {
  it("denies the call instead of waiting for an answer", async () => {
    const ctl = new AbortController();
    const pending = policy("ask", new HangingPrompter()).check(net, { url: "https://a.test/" }, ctl.signal);
    ctl.abort(new Error("interrupted"));
    expect(await pending).toEqual({ allowed: false, reason: "interrupted" });
  });

  it("does not ask at all once the turn is already interrupted", async () => {
    const p = new ScriptedPrompter(["yes"]);
    const ctl = new AbortController();
    ctl.abort();
    expect((await policy("ask", p).check(net, { url: "https://a.test/" }, ctl.signal)).allowed).toBe(false);
    expect(p.asked).toBe(0);
  });
});
