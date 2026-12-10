import type { OAuthCredential } from "@earendil-works/pi-ai";
import { googleAiUltraProvider } from "@earendil-works/pi-ai/providers/google-ai-ultra";
import type { GoogleAiUltraConfig } from "../../config/schema.js";
import type { AuthStorage } from "../auth_storage.js";
import { dpopKeySchema } from "../auth_storage.js";
import type { AuthProviderAdapter } from "../provider_adapter.js";
import type { AuthAccountInfo } from "../types.js";

export const GOOGLE_AI_ULTRA_PROVIDER_ID = "google-ai-ultra";
const ACCOUNT_ID = "default";

export function googleAiUltraOAuth(config: GoogleAiUltraConfig) {
  const oauth = googleAiUltraProvider(config).auth.oauth;
  if (!oauth) throw new Error("Google AI Ultra provider is missing OAuth support");
  return oauth;
}

export class GoogleAiUltraAdapter implements AuthProviderAdapter {
  readonly id = GOOGLE_AI_ULTRA_PROVIDER_ID;
  readonly label = "Google AI Ultra plan";

  addOAuthAccount(authStorage: AuthStorage, credentials: OAuthCredential): void {
    const oauthClientId = credentials.oauthClientId;
    if (typeof oauthClientId !== "string" || !oauthClientId) {
      throw new Error("Google AI Ultra sign-in is missing the OAuth client ID");
    }
    const parsed = dpopKeySchema.safeParse(credentials.dpopKey);
    if (!parsed.success) throw new Error("Google AI Ultra sign-in did not return a valid DPoP key");
    authStorage.update((data) => {
      data.providers[this.id] = {
        activeAccountId: ACCOUNT_ID,
        accounts: [
          {
            type: "oauth",
            accountId: ACCOUNT_ID,
            access: credentials.access,
            refresh: credentials.refresh,
            expires: credentials.expires,
            oauthClientId,
            dpopKey: parsed.data,
          },
        ],
      };
    });
  }

  removeAccount(authStorage: AuthStorage, accountId: string): boolean {
    return authStorage.update((data) => {
      if (accountId !== ACCOUNT_ID || !data.providers[this.id]) return false;
      delete data.providers[this.id];
      return true;
    });
  }

  useAccount(authStorage: AuthStorage, accountId: string): boolean {
    return (
      accountId === ACCOUNT_ID &&
      authStorage.getData().providers[this.id]?.activeAccountId === accountId
    );
  }

  async listAccountInfo(authStorage: AuthStorage): Promise<AuthAccountInfo[]> {
    const account = authStorage.getData().providers[this.id]?.accounts[0];
    if (account?.type !== "oauth") return [];
    return [
      {
        provider: this.id,
        accountId: account.accountId,
        credentialExpired: Date.now() >= account.expires,
      },
    ];
  }
}
