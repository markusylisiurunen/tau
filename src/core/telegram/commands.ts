import type { TelegramBotConfig } from "../config/schema.js";

const descriptions = {
  new: "start a new session",
  status: "show active session status",
  export_response: "export the last completed response as Markdown",
  persona: "choose a persona or preset",
  effort: "choose the reasoning effort for the next model call",
  prompt: "add a saved prompt without starting a turn",
  automations: "view and control session automations",
  reload: "reload instructions, MCP servers and session configuration while all agents are idle",
  compact: "compact session context",
  interrupt: "interrupt active run",
  auto_compact: "inspect or set the automatic compaction threshold",
  tts_on: "enable voice responses",
  tts_off: "disable voice responses",
};

export type TelegramBuiltinCommand = keyof typeof descriptions;

export function telegramCommandMenu(projectIds: string[], presets: TelegramBotConfig["presets"]) {
  const hidePersona = presets !== undefined && Object.keys(presets).length === 0;
  const commands = Object.entries(descriptions)
    .filter(([command]) => command !== "persona" || !hidePersona)
    .map(([command, description]) => ({ command, description }));
  if (projectIds.length > 1) {
    for (const id of projectIds) {
      commands.push({ command: `use_${id}`, description: `use ${id} for new sessions` });
    }
  }
  return commands;
}
