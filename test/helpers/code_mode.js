import { unavailable } from "../../dist/core/agent/capabilities.js";
import {
  createMemoryInboxStore,
  NotificationInbox,
} from "../../dist/core/agent/notification_inbox.js";
import { McpManager } from "../../dist/core/mcp/manager.js";
import { createCodeTool } from "../../dist/core/tools/code.js";
import { CodeJobRegistry } from "../../dist/core/tools/code_jobs.js";

export function createPackageTool(backend, pkg) {
  return createCodeTool({
    backend,
    cwd: process.cwd(),
    home: "/remote",
    codeJobs: new CodeJobRegistry(),
    summaries: [pkg],
    packagesFor: () => [pkg],
  });
}

/** The `createCodeToolDefinition` options every test needs, for an agent without optional capabilities. */
export function codeToolDefaults() {
  return {
    home: "/remote",
    history: {},
    mcp: new McpManager(),
    notifications: new NotificationInbox(createMemoryInboxStore()),
    capabilities: {
      delegation: unavailable("test"),
      completionNotifications: unavailable("test"),
      web: unavailable("test"),
      models: unavailable("test"),
    },
  };
}

export function toolBody(result) {
  return result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .replace(/^<tool-info>.*?<\/tool-info>\n?/, "")
    .trimEnd();
}
