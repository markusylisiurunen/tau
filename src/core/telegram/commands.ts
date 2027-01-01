import type { TelegramBotConfig } from "../config/schema.js";

const descriptions = {
  new: "start a new session",
  use: "choose the project for your next session",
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
  tts: "turn voice replies on or off",
};

export type TelegramBuiltinCommand = keyof typeof descriptions;

export function telegramCommandMenu(projectIds: string[], presets: TelegramBotConfig["presets"]) {
  const hidePersona = presets !== undefined && Object.keys(presets).length === 0;
  return Object.entries(descriptions)
    .filter(([command]) => command !== "persona" || !hidePersona)
    .filter(([command]) => command !== "use" || projectIds.length > 1)
    .map(([command, description]) => ({ command, description }));
}
