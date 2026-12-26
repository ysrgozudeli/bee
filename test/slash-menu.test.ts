import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import type { Interface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { Key } from "../src/cli/picker.js";
import { isCtrlBackspace, SlashMenu, translateKey } from "../src/cli/slash-menu.js";

const backspace = (sequence: string, meta = false): Key => ({ name: "backspace", ctrl: false, meta, sequence });

describe("Ctrl+Backspace", () => {
  it("is 0x7f on Windows and 0x08 elsewhere; plain Backspace is the other byte", () => {
    expect(isCtrlBackspace(backspace("\x7f"), "win32")).toBe(true);
    expect(isCtrlBackspace(backspace("\b"), "win32")).toBe(false);
    expect(isCtrlBackspace(backspace("\b"), "linux")).toBe(true);
    expect(isCtrlBackspace(backspace("\x7f"), "darwin")).toBe(false);
  });

  it("leaves Alt+Backspace alone (readline already deletes a word for it)", () => {
    expect(isCtrlBackspace(backspace("\x1b\b", true), "win32")).toBe(false);
  });

  it("reaches readline as Ctrl+W (delete the word before the cursor)", () => {
    const input = new EventEmitter();
    const received: Array<Key | undefined> = [];
    input.on("keypress", (_s: string | undefined, key: Key | undefined) => received.push(key));
    const rl = Object.assign(new EventEmitter(), { line: "fix the typo", write: () => {} });
    new SlashMenu(rl as unknown as Interface, input, { write: () => true } as never, () => 80);

    const ctrlByte = process.platform === "win32" ? "\x7f" : "\b";
    const plainByte = process.platform === "win32" ? "\b" : "\x7f";
    input.emit("keypress", ctrlByte, backspace(ctrlByte));
    input.emit("keypress", plainByte, backspace(plainByte));

    expect(received[0]).toMatchObject({ name: "w", ctrl: true });
    expect(received[1]).toMatchObject({ name: "backspace", ctrl: false });
  });
});

describe("Ctrl+Z", () => {
  const ctrlZ = (): Key => ({ name: "z", ctrl: true, shift: false, meta: false, sequence: "\x1a" });
  const ctrl6: Key = { name: "6", ctrl: true, shift: false, meta: false, sequence: "\x1e" };

  it("becomes readline's undo (Ctrl+-) on Windows", () => {
    expect(translateKey(ctrlZ(), "win32")).toMatchObject({ sequence: "\x1f" });
  });

  it("keeps its usual meaning (suspend) on Unix", () => {
    expect(translateKey(ctrlZ(), "linux")).toBeUndefined();
    expect(translateKey(ctrlZ(), "darwin")).toBeUndefined();
  });

  it("undo and redo a word deletion in a real readline", () => {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { columns: 80, isTTY: true });
    output.resume();
    const rl = createInterface({ input, output, terminal: true });
    const press = (key: Key) => {
      const t = translateKey(key, "win32") ?? key;
      input.emit("keypress", t.sequence, t);
    };
    for (const ch of "hello world") press({ name: ch, sequence: ch });
    press(backspace("\x7f")); // ctrl+backspace on Windows
    expect(rl.line).toBe("hello ");
    press(ctrlZ());
    expect(rl.line).toBe("hello world");
    press(ctrl6); // redo
    expect(rl.line).toBe("hello ");
    rl.close();
  });
});

describe("Shift+Tab", () => {
  const shiftTab: Key = { name: "tab", shift: true, ctrl: false, meta: false, sequence: "[Z" };
  const setup = () => {
    const input = new EventEmitter();
    const received: Array<Key | undefined> = [];
    input.on("keypress", (_s: string | undefined, key: Key | undefined) => received.push(key));
    const rl = Object.assign(new EventEmitter(), { line: "", write: () => {}, getCursorPos: () => ({ cols: 0 }) });
    const menu = new SlashMenu(rl as unknown as Interface, input, { write: () => true } as never, () => 80);
    let calls = 0;
    menu.onShiftTab = () => calls++;
    return { input, received, menu, calls: () => calls };
  };

  it("runs the handler at the prompt and never reaches readline", () => {
    const t = setup();
    t.menu.active = true;
    t.input.emit("keypress", shiftTab.sequence, shiftTab);
    expect(t.calls()).toBe(1);
    expect(t.received).toEqual([]);
  });

  it("does nothing while a turn runs (the menu is inactive)", () => {
    const t = setup();
    t.input.emit("keypress", shiftTab.sequence, shiftTab);
    expect(t.calls()).toBe(0);
    expect(t.received).toEqual([]);
  });
});

describe("history through slash commands", () => {
  const up: Key = { name: "up", ctrl: false, meta: false, shift: false, sequence: "\x1b[A" };
  const down: Key = { name: "down", ctrl: false, meta: false, shift: false, sequence: "\x1b[B" };
  const setup = () => {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { columns: 80, isTTY: true });
    output.resume();
    // readline's history is newest first
    const rl = createInterface({ input, output, terminal: true, history: ["/context", "fix the typo"] });
    const menu = new SlashMenu(rl as unknown as Interface, input, output as never, () => 80);
    menu.active = true;
    const press = (key: Key) => input.emit("keypress", key.sequence, key);
    return { rl, press };
  };

  it("↑/↓ walk past a recalled slash command instead of moving inside the menu", () => {
    const { rl, press } = setup();
    press(up);
    expect(rl.line).toBe("/context");
    press(up);
    expect(rl.line).toBe("fix the typo");
    press(down);
    expect(rl.line).toBe("/context");
    press(down);
    expect(rl.line).toBe("");
    rl.close();
  });

  it("editing a recalled slash command opens the menu again", () => {
    const { rl, press } = setup();
    press(up);
    press({ name: "backspace", ctrl: false, meta: false, shift: false, sequence: process.platform === "win32" ? "\b" : "\x7f" });
    expect(rl.line).toBe("/contex");
    press(up); // the menu has it now: moves the highlight, the line stays
    expect(rl.line).toBe("/contex");
    rl.close();
  });
});
