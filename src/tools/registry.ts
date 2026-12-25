import type { ToolSpec } from "../llm/types.js";
import type { AnyTool, Tool } from "./types.js";

/** Holds every tool available to the agent: built-ins, plugin tools and MCP tools. */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool<unknown>>();

  register(tool: AnyTool): this {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) throw new Error(`invalid tool name "${tool.name}"`);
    if (this.tools.has(tool.name)) throw new Error(`duplicate tool "${tool.name}"`);
    this.tools.set(tool.name, tool as Tool<unknown>);
    return this;
  }

  get(name: string): Tool<unknown> | undefined {
    return this.tools.get(name);
  }

  list(): Tool<unknown>[] {
    return [...this.tools.values()];
  }

  names(): Set<string> {
    return new Set(this.tools.keys());
  }

  /** Deterministic order matters: a stable tool list keeps provider-side prompt caches warm. */
  specs(): ToolSpec[] {
    return this.list().map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  }
}
