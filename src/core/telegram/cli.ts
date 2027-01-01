import { exportMarkdown } from "../commands/markdown_export.js";
import { createDefaultConfigDeps } from "../config/deps.js";
import { type ClientConfig, loadClientConfig } from "../config/ownership.js";
import { getElevenLabsApiKey, getOpenAIApiKey } from "../config/schema.js";
import { loadTelegramConfig, TelegramConfigError } from "./config.js";
import { startTelegramRuntime, TelegramRuntimeError } from "./runtime.js";
import type { TelegramSessionClient, TelegramSessionClientOptions } from "./session_manager.js";

export class TelegramCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramCliError";
  }
}

type ParsedTelegramArgs = {
  help: boolean;
  checkConfig: boolean;
  configFilePath?: string;
};

export type RunTelegramCommandOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  config?: ClientConfig;
  createSessionClient?: (options: TelegramSessionClientOptions) => Promise<TelegramSessionClient>;
  stdout?: (line: string) => void;
};

function requireTrimmedValue(value: string | undefined, message: string): string {
  if (typeof value !== "string") {
    throw new TelegramCliError(message);
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new TelegramCliError(message);
  }

  return trimmed;
}

function parseTelegramArgs(argv: string[]): ParsedTelegramArgs {
  let help = false;
  let checkConfig = false;
  let configFilePath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;

    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }

    if (arg === "--check-config") {
      checkConfig = true;
      continue;
    }

    if (arg === "--config-file") {
      configFilePath = requireTrimmedValue(argv[i + 1], "missing value for --config-file");
      i += 1;
      continue;
    }

    if (arg.startsWith("--config-file=")) {
      configFilePath = requireTrimmedValue(
        arg.slice("--config-file=".length),
        "missing value for --config-file",
      );
      continue;
    }

    throw new TelegramCliError(`unknown option: ${arg}`);
  }

  return {
    help,
    checkConfig,
    ...(configFilePath === undefined ? {} : { configFilePath }),
  };
}

export function printTelegramHelp(log: (line: string) => void = console.log): void {
  log(
    [
      "usage:",
      "  tau telegram --config-file <path> [--check-config]",
      "",
      "options:",
      "  --config-file <path>  telegram runner config file path.",
      "  --check-config        validate configuration without starting the runner.",
      "  --help                show this help and exit.",
    ].join("\n"),
  );
}

export async function runTelegramCommand(
  argv: string[],
  options: RunTelegramCommandOptions = {},
): Promise<void> {
  const parsed = parseTelegramArgs(argv);
  const stdout = options.stdout ?? console.log;

  if (parsed.help) {
    printTelegramHelp(stdout);
    return;
  }

  if (!parsed.configFilePath) {
    throw new TelegramCliError("missing --config-file <path>");
  }

  const telegramConfig = (() => {
    try {
      return loadTelegramConfig(parsed.configFilePath);
    } catch (error) {
      if (error instanceof TelegramConfigError) {
        throw new TelegramCliError(error.message);
      }
      throw error;
    }
  })();

  if (parsed.checkConfig) {
    stdout("telegram configuration is valid");
    return;
  }

  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const config = options.config ?? loadClientConfig(cwd, createDefaultConfigDeps());

  const { markdownExport } = config;
  const createSessionClient = options.createSessionClient;
  if (!createSessionClient) {
    throw new TelegramCliError("missing telegram session client factory");
  }

  const runtime = await (async () => {
    try {
      return await startTelegramRuntime({
        config: telegramConfig,
        exportMarkdown: markdownExport
          ? (markdown, signal) => exportMarkdown({ config: markdownExport, markdown, env, signal })
          : undefined,
        openAIApiKey: getOpenAIApiKey(config, env),
        elevenLabsApiKey: getElevenLabsApiKey(config, env),
        speechVoiceId: config.speech.voiceId,
        personalSpeechVocabulary: config.speech.personalVocabulary,
        createSessionClient,
        onLog: stdout,
      });
    } catch (error) {
      if (error instanceof TelegramRuntimeError) {
        throw new TelegramCliError(error.message);
      }
      throw error;
    }
  })();

  stdout("tau telegram running");

  await new Promise<void>((resolvePromise) => {
    let shuttingDown = false;

    const onSignal = () => {
      if (shuttingDown) {
        return;
      }

      shuttingDown = true;
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);

      void runtime.close().then(() => {
        resolvePromise();
      });
    };

    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
}
