import type { PreparedLocalSession } from "../../execution/prepare_local_session.js";
import { createTauSdkClientWithHostConfig } from "../../sdk/local_client.js";
import { createTuiClientTools, HostDiagnosticRelay, SessionChatApp } from "../../tui/index.js";
import { createLocalTuiSessionAttributes } from "../../tui/session_creation_attributes.js";
import { detectTerminalColors } from "../../tui/terminal_appearance.js";
import type { CliOptions } from "../cli.js";
import { builtinThemes } from "../config/builtin_themes.js";
import { createDefaultConfigDeps } from "../config/deps.js";
import { loadRuntimeBootstrap } from "../config/runtime.js";
import { loadModelResolver } from "../models/catalog.js";
import { getDefaultModelCatalogStorePath, RemoteModelCatalog } from "../models/remote_catalog.js";

type ChatLaunch = {
  cli: CliOptions;
  local: PreparedLocalSession;
  initialUserMessage: string | undefined;
};

export async function runChat(launch: ChatLaunch): Promise<never> {
  const hostDiagnostics = new HostDiagnosticRelay();
  const app = await openChat(launch, hostDiagnostics).catch((error) => {
    for (const warning of hostDiagnostics.takePendingConfigWarnings()) console.error(warning);
    throw error;
  });

  let isShuttingDown = false;
  const shutdown = async (code = 0) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    await app.stop();
    process.exit(code);
  };

  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));

  try {
    await app.start();
    return await new Promise<never>(() => undefined);
  } catch (err) {
    await app.stop();
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
  }
}

async function openChat(
  { cli, local, initialUserMessage }: ChatLaunch,
  hostDiagnostics: HostDiagnosticRelay,
) {
  const { cwd } = local;
  const configDeps = createDefaultConfigDeps();
  const remoteModelCatalog = new RemoteModelCatalog({
    path: getDefaultModelCatalogStorePath(configDeps.env.home()),
  });
  const catalog = remoteModelCatalog.snapshot({ refresh: process.env.TAU_OFFLINE === undefined });
  const modelResolver = loadModelResolver({ remoteCatalog: catalog });
  const bootstrap = loadRuntimeBootstrap(cwd, configDeps, modelResolver);
  const clientConfig = bootstrap.client;
  let sessionChatApp: SessionChatApp | undefined;
  hostDiagnostics.report({ event: "session_config_warnings", cwd, warnings: bootstrap.warnings });
  const clientTools = createTuiClientTools({
    enabled: !cli.noClientTools,
    getController: () => sessionChatApp?.getController(),
    commandTools: clientConfig.clientTools,
  });
  const terminalColors = detectTerminalColors();
  const sessionClient = await createTauSdkClientWithHostConfig(
    {
      cwd,
      persona: cli.personaId,
      reasoning: cli.reasoningOverride,
      noAgentContextFiles: cli.noAgentContextFiles,
      initialize: { client: { name: "tau-tui", version: "1" } },
      clientTools,
      onDiagnostic: (diagnostic) => hostDiagnostics.report(diagnostic),
    },
    bootstrap.host,
    { remoteModelCatalog, initialSession: { local, modelResolver } },
  );
  const app = await SessionChatApp.open({
    client: sessionClient,
    configuredClientToolNames: cli.noClientTools
      ? []
      : (clientConfig.clientTools ?? []).map((tool) => tool.name),
    targetLabel: "in-process",
    sessionSelection: {
      mode: "create",
      input: {
        executionEnvironment: { kind: "local", cwd },
        attributes: createLocalTuiSessionAttributes(cwd, local.files.promptBootstrap.promptContext),
      },
    },
    themes: builtinThemes,
    terminalColors,
    themeId: clientConfig.defaultTheme,
    initialUserMessage,
    config: clientConfig,
  });
  sessionChatApp = app;
  hostDiagnostics.attach(app.getController());
  return app;
}
