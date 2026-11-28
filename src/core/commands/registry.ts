import { dirname } from "node:path";
import type { Skill } from "../types.js";
import { formatPathForDisplay } from "../utils/format.js";

export type Command = (
  | { type: "help" }
  | { type: "copySessionId" }
  | { type: "copyText" }
  | { type: "exportResponse" }
  | { type: "copyCode" }
  | { type: "exit" }
  | { type: "new" }
  | { type: "rewind" }
  | { type: "diff"; argsText: string }
  | { type: "compactSummaryOnly" }
  | { type: "compactSummaryAndLast" }
  | { type: "reload" }
  | { type: "autoCompact"; input: string }
  | { type: "listen"; action: "record" | "retry" | "discard" }
  | { type: "speak" }
  | { type: "autoSpeak"; enabled: boolean | undefined }
  | { type: "persona"; id: string }
  | { type: "prompt"; id: string }
  | { type: "theme"; id: string }
  | { type: "unknown"; raw: string }
) & { extra?: string };

export type CommandId = Command["type"];
export type CommandArgument = "none" | "persona" | "prompt" | "theme";

export interface CommandInfo {
  id: CommandId;
  usage: string;
  description: string;
  autocompleteDescription?: string;
  argument: CommandArgument;
}

interface CommandDefinition<Ctx, T extends Command = Command> extends CommandInfo {
  parse: (raw: string) => T | null;
  run: (ctx: Ctx, command: T) => Promise<void> | void;
  hidden?: boolean;
  allowDuringStreaming?: boolean | ((command: T) => boolean);
}

export interface CommandDispatchContext {
  help: () => void;
  copySessionId: () => Promise<void>;
  copyText: () => Promise<void>;
  exportResponse: () => Promise<void>;
  copyCode: () => Promise<void>;
  exit: () => void;
  newSession: () => Promise<void>;
  rewind: () => void;
  diff: (argsText: string) => Promise<void> | void;
  compactSummaryOnly: (extra?: string) => Promise<void>;
  compactSummaryAndLast: (extra?: string) => Promise<void>;
  reload: () => Promise<void>;
  autoCompact: (input: string) => Promise<void>;
  listen: (action: "record" | "retry" | "discard") => Promise<void> | void;
  speak: () => Promise<void> | void;
  autoSpeak: (enabled: boolean | undefined) => Promise<void> | void;
  persona: (id: string) => void;
  prompt: (id: string) => void;
  theme: (id: string) => void;
  unknown: (raw: string) => void;
}

export interface HelpTextOptions {
  contextFiles?: string[];
  skills?: Skill[];
  themes?: string[];
  formatPath?: (path: string) => string;
  recordingShortcut?: string;
}

function formatSkillPath(fullPath: string, formatPath: (path: string) => string): string {
  return formatPath(dirname(dirname(fullPath)));
}

function splitCommandInput(raw: string): { command: string; extra?: string } {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\S+)(?:\s+(.*))?$/s);
  const command = match?.[1] ?? trimmed;
  const extra = match?.[2]?.trim();
  return extra ? { command, extra } : { command };
}

export class CommandRegistry<Ctx = unknown> {
  private readonly commands: Array<CommandDefinition<Ctx, Command>> = [];
  private readonly byId = new Map<CommandId, CommandDefinition<Ctx, Command>>();

  register<T extends Command>(definition: CommandDefinition<Ctx, T>): void {
    const def = definition as unknown as CommandDefinition<Ctx, Command>;
    this.commands.push(def);
    this.byId.set(definition.id, def);
  }

  parse(raw: string): Command {
    const trimmed = raw.trim();
    for (const command of this.commands) {
      if (command.hidden) continue;
      const match = command.parse(trimmed);
      if (match) return match;
    }
    return { type: "unknown", raw: trimmed };
  }

  async dispatch(command: Command, ctx: Ctx): Promise<void> {
    const handler = this.byId.get(command.type);
    if (!handler) return;
    await handler.run(ctx, command as Command);
  }

  list(): CommandInfo[] {
    return this.commands
      .filter((command) => !command.hidden)
      .map(({ parse, run, hidden, ...info }) => info);
  }

  allowsDuringStreaming(command: Command): boolean {
    const permission = this.byId.get(command.type)?.allowDuringStreaming;
    return typeof permission === "function" ? permission(command) : Boolean(permission);
  }

  buildHelpText(options: HelpTextOptions = {}): string {
    const lines: string[] = [];
    const { contextFiles, skills, themes } = options;
    const formatPath = options.formatPath ?? formatPathForDisplay;

    if (contextFiles && contextFiles.length > 0) {
      lines.push("context:");
      contextFiles.forEach((contextFile) => {
        lines.push(`  ${formatPath(contextFile)}`);
      });
    }
    if (skills && skills.length > 0) {
      if (lines.length > 0) {
        lines.push("");
      }
      lines.push("skills:");
      skills.forEach((skill) => {
        lines.push(`  ${skill.name} (${formatSkillPath(skill.path, formatPath)})`);
      });
    }
    if (lines.length > 0) {
      lines.push("");
    }

    const hasThemes = (themes?.length ?? 0) > 0;
    const commands = this.list().filter(
      (command) => command.id !== "copySessionId" && (command.argument !== "theme" || hasThemes),
    );
    const commandEntries = commands.map((command): [string, string] => [
      command.usage,
      command.description,
    ]);

    const keyEntries: Array<[string, string]> = [
      ["shift+tab", "cycle reasoning effort"],
      ["ctrl+p", "cycle personality"],
      ["ctrl+t", "toggle thoughts visibility"],
      ["ctrl+s", "stash input to clipboard"],
      [options.recordingShortcut ?? "ctrl+y", "toggle voice recording"],
      ["enter", "steer running assistant with editor input"],
      ["ctrl+enter", "queue editor input for the next turn"],
      ["alt+up", "cancel pending messages into editor"],
      ["enter x2", "retry last response"],
      ["esc x2", "clear current prompt"],
      ["esc", "interrupt active task"],
    ];

    const commandPad = Math.max(...commandEntries.map(([cmd]) => cmd.length));
    const keyPad = Math.max(...keyEntries.map(([key]) => key.length));

    lines.push("commands:");
    for (const [cmd, desc] of commandEntries) {
      lines.push(`  ${cmd.padEnd(commandPad)}  ${desc}`);
    }
    lines.push("", "keys:");
    for (const [key, desc] of keyEntries) {
      lines.push(`  ${key.padEnd(keyPad)}  ${desc}`);
    }

    return lines.join("\n");
  }
}

export function createCommandRegistry(): CommandRegistry<CommandDispatchContext> {
  const registry = new CommandRegistry<CommandDispatchContext>();

  registry.register({
    id: "help",
    usage: "/help",
    description: "show this help",
    autocompleteDescription: "show commands and keyboard shortcuts",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/help") return null;
      return { type: "help", extra };
    },
    run: (ctx) => ctx.help(),
  });

  registry.register({
    id: "exit",
    usage: "/exit",
    description: "exit tau",
    autocompleteDescription: "close the TUI",
    argument: "none",
    allowDuringStreaming: true,
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/exit") return null;
      return { type: "exit", extra };
    },
    run: (ctx) => ctx.exit(),
  });

  registry.register({
    id: "new",
    usage: "/new",
    description: "new session",
    autocompleteDescription: "start a new session",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/new") return null;
      return { type: "new", extra };
    },
    run: (ctx) => ctx.newSession(),
  });

  registry.register({
    id: "rewind",
    usage: "/rewind",
    description: "rewind context to an earlier user message",
    autocompleteDescription: "choose an earlier user message",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/rewind") return null;
      return { type: "rewind", extra };
    },
    run: (ctx) => ctx.rewind(),
  });

  registry.register({
    id: "diff",
    usage: "/diff [git diff args...]",
    description: "open the local diff review tool for the session diff",
    autocompleteDescription: "review a git diff",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/diff") return null;
      return { type: "diff", argsText: extra ?? "", extra };
    },
    run: (ctx, command) => ctx.diff(command.argsText),
  });

  registry.register({
    id: "autoCompact",
    usage: "/auto-compact [tokens|default]",
    description: "inspect or set the automatic compaction threshold",
    autocompleteDescription: "inspect or set the automatic compaction threshold",
    argument: "none",
    allowDuringStreaming: true,
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      return command === "/auto-compact" ? { type: "autoCompact", input: extra ?? "" } : null;
    },
    run: (ctx, command) => ctx.autoCompact(command.input),
  });

  registry.register({
    id: "compactSummaryOnly",
    usage: "/compact-all",
    description: "summarize and start new session",
    autocompleteDescription: "replace all history with a summary",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/compact-all") return null;
      return { type: "compactSummaryOnly", extra };
    },
    run: (ctx, command) => ctx.compactSummaryOnly(command.extra),
  });

  registry.register({
    id: "compactSummaryAndLast",
    usage: "/compact-keep-last",
    description: "summarize and include previous last assistant message",
    autocompleteDescription: "summarize history and retain the last response",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/compact-keep-last") return null;
      return { type: "compactSummaryAndLast", extra };
    },
    run: (ctx, command) => ctx.compactSummaryAndLast(command.extra),
  });

  registry.register({
    id: "reload",
    usage: "/reload",
    description: "reload prompts, skills, themes, and AGENTS.md",
    autocompleteDescription: "reload prompts, skills, themes, and AGENTS.md",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/reload") return null;
      return { type: "reload", extra };
    },
    run: (ctx) => ctx.reload(),
  });

  registry.register({
    id: "listen",
    usage: "/listen [retry|discard]",
    description: "record, retry, or discard voice input",
    autocompleteDescription: "record or recover voice input",
    argument: "none",
    allowDuringStreaming: true,
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/listen") return null;
      if (!extra) return { type: "listen", action: "record" };
      if (extra === "retry" || extra === "discard") {
        return { type: "listen", action: extra };
      }
      return null;
    },
    run: (ctx, command) => ctx.listen(command.action),
  });

  registry.register({
    id: "autoSpeak",
    usage: "/auto-speak [on|off]",
    description: "toggle automatic reading of final responses",
    autocompleteDescription: "toggle automatic reading of final responses",
    argument: "none",
    allowDuringStreaming: true,
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/auto-speak" || (extra && extra !== "on" && extra !== "off")) return null;
      return { type: "autoSpeak", enabled: extra ? extra === "on" : undefined };
    },
    run: (ctx, command) => ctx.autoSpeak(command.enabled),
  });

  registry.register({
    id: "speak",
    usage: "/speak",
    description: "speak the last assistant message aloud",
    autocompleteDescription: "read the last response aloud",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/speak") return null;
      return { type: "speak", extra };
    },
    run: (ctx) => ctx.speak(),
  });

  registry.register({
    id: "exportResponse",
    usage: "/export-response",
    description: "send the latest completed response to the configured Markdown service",
    autocompleteDescription: "export the latest completed response as Markdown",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/export-response") return null;
      return { type: "exportResponse", extra };
    },
    run: (ctx) => ctx.exportResponse(),
  });

  registry.register({
    id: "copySessionId",
    usage: "/copy-session-id",
    description: "copy the current session ID to the clipboard",
    argument: "none",
    allowDuringStreaming: true,
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/copy-session-id") return null;
      return { type: "copySessionId", extra };
    },
    run: (ctx) => ctx.copySessionId(),
  });

  registry.register({
    id: "copyText",
    usage: "/copy-text",
    description: "copy last assistant message",
    autocompleteDescription: "copy the last response as plain text",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/copy-text") return null;
      return { type: "copyText", extra };
    },
    run: (ctx) => ctx.copyText(),
  });

  registry.register({
    id: "copyCode",
    usage: "/copy-code",
    description: "copy code blocks from last assistant message",
    autocompleteDescription: "copy code blocks from the last response",
    argument: "none",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      if (command !== "/copy-code") return null;
      return { type: "copyCode", extra };
    },
    run: (ctx) => ctx.copyCode(),
  });

  registry.register({
    id: "persona",
    usage: "/persona:<id>",
    description: "switch persona",
    autocompleteDescription: "change model, instructions, and tools",
    argument: "persona",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      const match = command.match(/^\/persona:(.+)$/i);
      const id = match?.[1]?.trim() ?? "";
      if (!id) return null;
      return { type: "persona", id, extra };
    },
    run: (ctx, command) => ctx.persona(command.id),
  });

  registry.register({
    id: "prompt",
    usage: "/prompt:<id>",
    description: "insert prompt template",
    autocompleteDescription: "insert a saved prompt into the editor",
    argument: "prompt",
    allowDuringStreaming: true,
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      const match = command.match(/^\/prompt:(.+)$/i);
      const id = match?.[1]?.trim() ?? "";
      if (!id) return null;
      return { type: "prompt", id, extra };
    },
    run: (ctx, command) => ctx.prompt(command.id),
  });

  registry.register({
    id: "theme",
    usage: "/theme:<id>",
    description: "switch theme",
    autocompleteDescription: "change TUI colors",
    argument: "theme",
    parse: (raw) => {
      const { command, extra } = splitCommandInput(raw);
      const match = command.match(/^\/theme:(.+)$/i);
      const id = match?.[1]?.trim() ?? "";
      if (!id) return null;
      return { type: "theme", id, extra };
    },
    run: (ctx, command) => ctx.theme(command.id),
  });

  registry.register<{ type: "unknown"; raw: string }>({
    id: "unknown",
    usage: "",
    description: "",
    argument: "none",
    hidden: true,
    parse: () => null,
    run: (ctx, command) => ctx.unknown(command.raw),
  });

  return registry;
}
