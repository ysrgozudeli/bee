import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentEvent } from "./agent/events.js";
import type { AnyTool } from "./tools/types.js";
import type { ToolCall } from "./llm/types.js";

/**
 * A plugin is a plain ES module listed in config `plugins`. Export it as `default`:
 *
 *   export default { name: "my-plugin", tools: () => [myTool], onEvent: (e) => {...} } satisfies BeePlugin;
 *
 * Plugins can add tools, observe every agent event (logging, metrics, notifications), and veto tool calls
 * before they run (policy hooks).
 */
export interface BeePlugin {
  name: string;
  tools?: () => AnyTool[] | Promise<AnyTool[]>;
  onEvent?: (event: AgentEvent) => void;
  /** Return a reason string to block the call (the reason is shown to the model). */
  beforeToolCall?: (call: ToolCall) => string | undefined | Promise<string | undefined>;
}

export async function loadPlugins(specs: readonly string[], baseDir: string): Promise<BeePlugin[]> {
  const plugins: BeePlugin[] = [];
  for (const spec of specs) {
    const target =
      spec.startsWith(".") || path.isAbsolute(spec) ? pathToFileURL(path.resolve(baseDir, spec)).href : spec;
    const mod = (await import(target)) as { default?: BeePlugin };
    if (!mod.default?.name) throw new Error(`plugin "${spec}" has no default export with a name`);
    plugins.push(mod.default);
  }
  return plugins;
}
