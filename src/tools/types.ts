import { z } from "zod";
import type { FileTracker } from "./file-tracker.js";
import type { Workspace } from "./workspace.js";

/**
 * What a tool can do; drives the permission policy. `network` reaches outside the machine: it reads like a
 * read tool, but whatever goes into its arguments leaves the machine, so it is approved like a write.
 */
export type ToolKind = "read" | "write" | "execute" | "network";

/** How a call is remembered for "always" grants, and whether it is pre-approved by config. */
export interface ApprovalInfo {
  /** Grant key, e.g. `web_fetch:example.com`; "always" applies to later calls with the same key. */
  key: string;
  /** When set, the call needs no approval; the text is the reason shown in logs. */
  preapproved?: string;
}

export interface ToolContext {
  workspace: Workspace;
  signal: AbortSignal;
  commandTimeoutMs: number;
  /** Shell used by run_command; `true` = platform default. */
  shell: string | true;
  /** The files the model has read this conversation (edit and write require a fresh read). */
  files: FileTracker;
  /**
   * The most characters of output the model will see from this call (the agent cuts longer output and saves
   * it to a file). Tools that can stop cleanly, like read_file at a line boundary, stay within it.
   */
  maxOutputChars?: number;
}

export interface ToolResult {
  output: string;
  isError?: boolean;
}

/**
 * A tool the model can call. `parameters` is the JSON Schema shown to the model; `parse` validates and
 * types the raw arguments before `execute` runs (models *will* send malformed arguments).
 */
export interface Tool<A = unknown> {
  readonly name: string;
  readonly description: string;
  readonly kind: ToolKind;
  readonly parameters: Record<string, unknown>;
  parse(raw: unknown): A;
  /** One-line human description of a call, used in permission prompts and logs. */
  summarize(args: A): string;
  /** Optional: finer-grained approval than "the whole tool" (defaults to the tool name). */
  approval?(args: A): ApprovalInfo;
  execute(args: A, ctx: ToolContext): Promise<ToolResult>;
}

/**
 * Define a tool from a zod schema: one source of truth for the JSON Schema the model sees, runtime
 * validation, and the TypeScript type of `args`.
 */
export function defineTool<S extends z.ZodType>(def: {
  name: string;
  description: string;
  kind: ToolKind;
  schema: S;
  summarize?: (args: z.infer<S>) => string;
  approval?: (args: z.infer<S>) => ApprovalInfo;
  execute: (args: z.infer<S>, ctx: ToolContext) => Promise<ToolResult>;
}): Tool<z.infer<S>> {
  const parameters = z.toJSONSchema(def.schema, { target: "draft-7" }) as Record<string, unknown>;
  delete parameters.$schema;
  return {
    name: def.name,
    description: def.description,
    kind: def.kind,
    parameters,
    parse: (raw) => def.schema.parse(raw),
    summarize: def.summarize ?? ((args) => `${def.name} ${JSON.stringify(args)}`),
    ...(def.approval ? { approval: def.approval } : {}),
    execute: def.execute,
  };
}

/** A tool error with a message meant for the model (it will read it and try something else). */
export class ToolError extends Error {}

export const ok = (output: string): ToolResult => ({ output });
export const fail = (output: string): ToolResult => ({ output, isError: true });

/** A tool of any argument type, for heterogeneous collections (registries, plugin tool lists). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = Tool<any>;
