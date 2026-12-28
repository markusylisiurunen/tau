import { describe, expect, it, vi } from "vitest";
import { createLocalTelegramSessionClient } from "../dist/core/telegram/local_session_client.js";
import { createTelegramFileTools } from "../dist/core/telegram/send_file.js";

describe("local Telegram session client", () => {
  it("passes the chat's file tools and session defaults to the SDK", async () => {
    const createSdkClient = vi.fn();
    const hostConfig = { history: { endpoint: "https://history.example.com" } };
    const remoteModelCatalog = { snapshot: vi.fn(() => new Map()) };
    const clientTools = createTelegramFileTools(
      { sendPhoto: vi.fn(), sendVideo: vi.fn(), sendAudio: vi.fn(), sendDocument: vi.fn() },
      123,
    );
    const personaSelection = { personaId: "gpt-6.2-sol-coder", reasoning: "high" };
    const autoCompactDefaults = { thresholdTokens: 128000 };

    await createLocalTelegramSessionClient({
      client: {
        cwd: "/workspace",
        ownerId: "telegram:bot:chat:123",
        clientTools,
        personaSelection,
        autoCompactDefaults,
      },
      hostConfig,
      remoteModelCatalog,
      deps: { createSdkClient },
    });

    expect(createSdkClient).toHaveBeenCalledWith(
      {
        cwd: "/workspace",
        initialize: { client: { name: "tau-telegram", version: "1" } },
        clientTools,
      },
      hostConfig,
      { remoteModelCatalog, initialPersonaSelection: personaSelection, autoCompactDefaults },
    );
  });
});
