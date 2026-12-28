import { createTauSdkClientWithHostConfig } from "../../sdk/local_client.js";
import type { TauSdkHostDiagnostic } from "../../sdk/types.js";
import type { HostConfig } from "../config/ownership.js";
import type { RemoteModelCatalog } from "../models/remote_catalog.js";
import type { TelegramSessionClient, TelegramSessionClientOptions } from "./session_manager.js";

export async function createLocalTelegramSessionClient(options: {
  client: TelegramSessionClientOptions;
  hostConfig: HostConfig;
  remoteModelCatalog: RemoteModelCatalog;
  reportDiagnostic?: (diagnostic: TauSdkHostDiagnostic) => void;
  deps?: { createSdkClient: typeof createTauSdkClientWithHostConfig };
}): Promise<TelegramSessionClient> {
  const createSdkClient = options.deps?.createSdkClient ?? createTauSdkClientWithHostConfig;
  return await createSdkClient(
    {
      cwd: options.client.cwd,
      initialize: { client: { name: "tau-telegram", version: "1" } },
      clientTools: options.client.clientTools,
      ...(options.reportDiagnostic ? { onDiagnostic: options.reportDiagnostic } : {}),
    },
    options.hostConfig,
    {
      remoteModelCatalog: options.remoteModelCatalog,
      autoCompactDefaults: options.client.autoCompactDefaults,
      initialPersonaSelection: options.client.personaSelection,
    },
  );
}
