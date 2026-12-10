import type { OAuthCredential } from "@earendil-works/pi-ai";
import type { AuthStorage } from "./auth_storage.js";
import type { AuthProviderAdapter } from "./provider_adapter.js";
import { GoogleAiUltraAdapter } from "./providers/google_ai_ultra.js";
import { OpenAICodexAdapter } from "./providers/openai_codex.js";
import type { AuthAccountInfo } from "./types.js";

export type AuthProviderAccounts = {
  providerId: string;
  providerLabel: string;
  accounts: AuthAccountInfo[];
  selectedAccountId?: string;
};

export class AuthManager {
  private readonly adapters: Map<string, AuthProviderAdapter>;

  constructor(
    private readonly authStorage: AuthStorage,
    adapters?: AuthProviderAdapter[],
  ) {
    const defaultAdapters = adapters ?? [new OpenAICodexAdapter(), new GoogleAiUltraAdapter()];
    this.adapters = new Map(defaultAdapters.map((adapter) => [adapter.id, adapter]));
  }

  listProviders(): { id: string; label: string }[] {
    return [...this.adapters.values()].map((adapter) => ({
      id: adapter.id,
      label: adapter.label,
    }));
  }

  async listProviderAccounts(): Promise<AuthProviderAccounts[]> {
    this.authStorage.reload();
    const invalidReason = this.authStorage.getInvalidReason();
    if (invalidReason) {
      throw new Error(invalidReason);
    }

    const results: AuthProviderAccounts[] = [];
    for (const adapter of this.adapters.values()) {
      const accounts = await adapter.listAccountInfo(this.authStorage);
      if (accounts.length > 0) {
        const selectedAccountId =
          this.authStorage.getData().providers[adapter.id]?.activeAccountId ?? undefined;
        results.push({
          providerId: adapter.id,
          providerLabel: adapter.label,
          accounts,
          selectedAccountId,
        });
      }
    }
    return results;
  }

  addOAuthAccount(providerId: string, credentials: OAuthCredential): void {
    const adapter = this.getAdapter(providerId);
    this.authStorage.reload();
    adapter.validateOAuthCredentials?.(credentials);
    adapter.addOAuthAccount(this.authStorage, credentials);
  }

  removeAccount(providerId: string, accountId: string): void {
    const adapter = this.getAdapter(providerId);
    this.authStorage.reload();
    const removed = adapter.removeAccount(this.authStorage, accountId);
    if (!removed) {
      throw new Error(`account "${accountId}" not found for provider "${providerId}"`);
    }
  }

  useAccount(providerId: string, accountId: string): void {
    const adapter = this.getAdapter(providerId);
    this.authStorage.reload();
    const invalidReason = this.authStorage.getInvalidReason();
    if (invalidReason) {
      throw new Error(invalidReason);
    }
    const updated = adapter.useAccount(this.authStorage, accountId);
    if (!updated) {
      throw new Error(`account "${accountId}" not found for provider "${providerId}"`);
    }
  }

  private getAdapter(providerId: string): AuthProviderAdapter {
    const adapter = this.adapters.get(providerId);
    if (!adapter) {
      throw new Error(`unsupported auth provider "${providerId}"`);
    }
    return adapter;
  }
}
