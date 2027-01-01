import {
  createTelegramApi,
  startTelegramAdapter,
  type TelegramAdapterHandle,
  type TelegramAdapterOptions,
} from "./adapter.js";
import type { TelegramConfig } from "./config.js";
import {
  createTelegramProjectPreferenceStore,
  resolveTelegramProjectPreferencesPath,
} from "./project_preferences.js";
import { createTelegramFileTools } from "./send_file.js";
import {
  createTelegramSessionManager,
  resolveTelegramSessionStatePath,
  type TelegramSessionClient,
  type TelegramSessionClientOptions,
  type TelegramSessionManager,
} from "./session_manager.js";
import { sweepStaleTelegramTtsTempDirs } from "./tts.js";

export type TelegramRuntimeDependencies = {
  startTelegramAdapter: typeof startTelegramAdapter;
  createTelegramApi: typeof createTelegramApi;
};

export type StartTelegramRuntimeOptions = {
  config: TelegramConfig;
  exportMarkdown?: TelegramAdapterOptions["exportMarkdown"];
  openAIApiKey?: string;
  elevenLabsApiKey?: string;
  speechVoiceId?: string;
  personalSpeechVocabulary?: string[];
  createSessionClient: (options: TelegramSessionClientOptions) => Promise<TelegramSessionClient>;
  onLog?: (line: string) => void;
  deps?: Partial<TelegramRuntimeDependencies>;
};

export type TelegramRuntimeHandle = {
  close(): Promise<void>;
};

export class TelegramRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramRuntimeError";
  }
}

type RuntimeResources = {
  telegramAdapters: TelegramAdapterHandle[];
  sessionManager: TelegramSessionManager;
};

type RuntimeLogEntry = {
  level: string;
  message: string;
  data?: unknown;
};

const MAX_RUNTIME_LOG_CAUSE_LENGTH = 500;

const defaultDeps: TelegramRuntimeDependencies = {
  startTelegramAdapter,
  createTelegramApi,
};

function formatRuntimeLogCause(data: unknown): string {
  if (
    typeof data !== "object" ||
    data === null ||
    !("cause" in data) ||
    typeof data.cause !== "string"
  ) {
    return "";
  }

  const cause = data.cause.trim().replace(/\s+/g, " ");
  if (cause.length <= MAX_RUNTIME_LOG_CAUSE_LENGTH) {
    return cause;
  }

  return `${cause.slice(0, MAX_RUNTIME_LOG_CAUSE_LENGTH - 1)}…`;
}

function formatRuntimeLogContext(data: unknown): string {
  if (typeof data !== "object" || data === null) {
    return "";
  }

  const fields: string[] = [];
  const record = data as Record<string, unknown>;
  for (const key of ["sessionId", "messageId"] as const) {
    if (typeof record[key] === "string") {
      fields.push(`${key}=${JSON.stringify(record[key])}`);
    }
  }
  for (const key of ["chatId", "attempts"] as const) {
    if (typeof record[key] === "number" && Number.isFinite(record[key])) {
      fields.push(`${key}=${record[key]}`);
    }
  }

  return fields.length > 0 ? ` [${fields.join(" ")}]` : "";
}

function formatRuntimeLog(scope: string, entry: RuntimeLogEntry): string {
  const context = formatRuntimeLogContext(entry.data);
  const cause = formatRuntimeLogCause(entry.data);
  return `[${scope}:${entry.level}] ${entry.message}${context}${cause ? `: ${cause}` : ""}`;
}

async function closeRuntimeResources(resources: Partial<RuntimeResources>): Promise<void> {
  await Promise.allSettled([
    ...(resources.telegramAdapters ?? []).map((adapter) => adapter.close()),
    ...(resources.sessionManager ? [resources.sessionManager.close()] : []),
  ]);
}

class TelegramRuntime implements TelegramRuntimeHandle {
  private readonly resources: RuntimeResources;
  private closePromise?: Promise<void>;

  constructor(resources: RuntimeResources) {
    this.resources = resources;
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      await this.closePromise;
      return;
    }

    this.closePromise = closeRuntimeResources(this.resources);
    await this.closePromise;
  }
}

export async function startTelegramRuntime(
  options: StartTelegramRuntimeOptions,
): Promise<TelegramRuntimeHandle> {
  const deps = {
    ...defaultDeps,
    ...options.deps,
  };

  const sessionManager = createTelegramSessionManager({
    projects: options.config.projects,
    environmentForOwner: (ownerId) => {
      const match = /^telegram:(.+):chat:(-?\d+)$/.exec(ownerId ?? "");
      if (!match) return {};
      const bot = options.config.bots[match[1] ?? ""];
      if (!bot) throw new Error("unknown Telegram session owner");
      return bot.env ?? {};
    },
    workspaceRoot: options.config.workspaceRoot,
    maxSessions: options.config.maxSessions,
    persistencePath: resolveTelegramSessionStatePath(options.config.workspaceRoot),
    onLog: (entry) => {
      options.onLog?.(formatRuntimeLog("telegram", entry));
    },
    createClient: async (client) => {
      const match = /^telegram:(.+):chat:(-?\d+)$/.exec(client.ownerId ?? "");
      if (!match) return await options.createSessionClient(client);
      const [, botId, chatIdText] = match;
      if (botId === undefined) throw new Error("invalid Telegram session owner");
      const bot = options.config.bots[botId];
      const chatId = Number(chatIdText);
      if (!bot?.botToken || !Number.isSafeInteger(chatId)) {
        throw new Error("invalid Telegram session owner or missing bot token");
      }
      const preset =
        bot.startup.source === "preset" ? bot.presets?.[bot.startup.preset] : undefined;
      return await options.createSessionClient({
        ...client,
        personaSelection:
          preset?.source === "persona"
            ? {
                personaId: preset.persona,
                reasoning: preset.reasoning,
                autoCompactThresholdTokens: preset.autoCompactThresholdTokens,
              }
            : { personaId: null },
        autoCompactDefaults: {
          ...(bot.autoCompactThresholdTokens !== undefined
            ? { thresholdTokens: bot.autoCompactThresholdTokens }
            : {}),
        },
        clientTools: createTelegramFileTools(deps.createTelegramApi(bot.botToken), chatId),
      });
    },
  });

  const projectPreferences = createTelegramProjectPreferenceStore(
    resolveTelegramProjectPreferencesPath(options.config.workspaceRoot),
  );
  const telegramAdapters: TelegramAdapterHandle[] = [];

  try {
    await Promise.all([
      sessionManager.initialize(),
      projectPreferences.initialize(),
      sweepStaleTelegramTtsTempDirs(),
    ]);

    for (const [botId, botConfig] of Object.entries(options.config.bots)) {
      if (!botConfig.botToken) {
        throw new TelegramRuntimeError(`telegram bot '${botId}' is missing required botToken`);
      }

      const allowedProjectIds = botConfig.allowedProjectIds ?? Object.keys(options.config.projects);
      const scopedProjects: typeof options.config.projects = {};

      for (const projectId of allowedProjectIds) {
        const project = options.config.projects[projectId];
        if (project) {
          scopedProjects[projectId] = project;
        }
      }

      const telegramAdapter = await deps.startTelegramAdapter({
        botId,
        botToken: botConfig.botToken,
        projects: scopedProjects,
        defaultProjectId: botConfig.defaultProjectId,
        systemMessage: botConfig.systemMessage,
        presets: botConfig.presets,
        allowedUserIds: botConfig.allowedUserIds,
        allowedChatIds: botConfig.allowedChatIds,
        speechCleanupStyle: botConfig.speechCleanupStyle,
        exportMarkdown: options.exportMarkdown,
        openAIApiKey: options.openAIApiKey,
        elevenLabsApiKey: options.elevenLabsApiKey,
        speechVoiceId: options.speechVoiceId,
        personalSpeechVocabulary: options.personalSpeechVocabulary,
        sessionManager,
        projectPreferences,
        onLog: (entry) => {
          options.onLog?.(formatRuntimeLog(`telegram:${botId}`, entry));
        },
      });

      telegramAdapters.push(telegramAdapter);
      options.onLog?.(`tau telegram adapter enabled (${botId})`);
    }
  } catch (error) {
    await closeRuntimeResources({
      telegramAdapters,
      sessionManager,
    });

    if (error instanceof TelegramRuntimeError) {
      throw error;
    }

    throw new TelegramRuntimeError(
      `failed to start telegram runtime: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return new TelegramRuntime({
    telegramAdapters,
    sessionManager,
  });
}
