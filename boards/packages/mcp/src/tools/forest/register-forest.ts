import type { ToolClient } from "../register.js";
import type { RegisterTool } from "../register-tool.js";
import { registerForestCardTools } from "./card-tools.js";
import { registerForestLineTools } from "./line-tools.js";
import { registerForestMemoryTools } from "./memory-tools.js";
import { registerForestReadTools } from "./read-tools.js";
import { registerForestSessionTools } from "./session-tools.js";
import { registerForestWorkStateTools } from "./work-state-tools.js";
import { registerForestWriteTools } from "./write-tools.js";

export function registerForestTools(
  registerTool: RegisterTool,
  client: ToolClient,
  options: { sessionMeta?: boolean } = {},
) {
  registerForestReadTools(registerTool, client);
  registerForestWriteTools(registerTool, client);
  registerForestCardTools(registerTool, client);
  registerForestLineTools(registerTool, client);
  registerForestMemoryTools(registerTool, client);
  registerForestWorkStateTools(registerTool, client);
  // TB-295: the remote /mcp has its own session and does not carry these
  // headers, so the registration tool is exposed by the stdio server only.
  if (options.sessionMeta) registerForestSessionTools(registerTool);
}
