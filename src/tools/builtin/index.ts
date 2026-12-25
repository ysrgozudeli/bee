import type { AnyTool } from "../types.js";
import { editFileTool, listDirTool, readFileTool, writeFileTool } from "./fs-tools.js";
import { globTool, grepTool } from "./search-tools.js";
import { runCommandTool } from "./shell-tool.js";
import { webTools, type WebToolConfig } from "./web-tools.js";

/**
 * The tools every session gets. `web` carries the parsed `web` config section: when it is absent or
 * disabled, the web tools are not registered at all (the tool list stays stable within a session).
 */
export const builtinTools = (web?: WebToolConfig): AnyTool[] => [
  readFileTool,
  listDirTool,
  globTool,
  grepTool,
  editFileTool,
  writeFileTool,
  runCommandTool,
  ...webTools(web),
];
