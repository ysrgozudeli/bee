import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool, ToolKind } from "../tools/types.js";

export type McpServerConfig =
  | { command: string; args?: string[]; env?: Record<string, string>; kind?: ToolKind; enabled?: boolean }
  | { url: string; headers?: Record<string, string>; kind?: ToolKind; enabled?: boolean };

/**
 * Connects to Model Context Protocol servers and exposes their tools as bee tools named
 * `mcp__<server>__<tool>`. MCP is the standard way to give agents new capabilities (databases, browsers,
 * issue trackers...) without writing code in the agent itself.
 */
export class McpManager {
  private readonly clients: Client[] = [];

  async connect(
    servers: Record<string, McpServerConfig>,
    onError: (server: string, err: Error) => void,
  ): Promise<Tool[]> {
    const tools: Tool[] = [];
    for (const [server, cfg] of Object.entries(servers)) {
      if (cfg.enabled === false) continue;
      try {
        const client = new Client({ name: "bee", version: "0.1.0" });
        const transport =
          "command" in cfg
            ? new StdioClientTransport({
                command: cfg.command,
                args: cfg.args ?? [],
                env: { ...(process.env as Record<string, string>), ...cfg.env },
                stderr: "ignore",
              })
            : new StreamableHTTPClientTransport(new URL(cfg.url), {
                requestInit: { headers: cfg.headers ?? {} },
              });
        await client.connect(transport);
        this.clients.push(client);
        const { tools: listed } = await client.listTools();
        for (const t of listed) tools.push(wrap(client, server, t, cfg.kind ?? "execute"));
      } catch (err) {
        onError(server, err as Error);
      }
    }
    return tools;
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.clients.map((c) => c.close()));
  }
}

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

function wrap(client: Client, server: string, t: ListedTool, kind: ToolKind): Tool<Record<string, unknown>> {
  const name = `mcp__${server}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return {
    name,
    description: `[MCP ${server}] ${t.description ?? t.name}`,
    kind,
    parameters: t.inputSchema,
    parse: (raw) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw))
        throw new Error("arguments must be an object");
      return raw as Record<string, unknown>;
    },
    summarize: (args) => `${server}.${t.name} ${JSON.stringify(args).slice(0, 120)}`,
    async execute(args, ctx) {
      const res = await client.callTool({ name: t.name, arguments: args }, undefined, { signal: ctx.signal });
      const content = Array.isArray(res.content) ? res.content : [];
      const text = content
        .map((c: { type: string; text?: string }) => (c.type === "text" ? c.text : `[${c.type} content]`))
        .join("\n");
      return { output: text || "(no content)", isError: res.isError === true };
    },
  };
}
