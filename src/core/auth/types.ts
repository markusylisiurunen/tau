import type { OAuthClientInformationMixed, OAuthTokens } from "@earendil-works/pi-mcp/oauth";

export type StoredApiKeyAccount = {
  type: "api_key";
  accountId: string;
  key: string;
};

export type StoredDpopKey = { kty: "EC"; crv: "P-256"; x: string; y: string; d: string };

export type StoredOAuthAccount = {
  type: "oauth";
  accountId: string;
  providerAccountId?: string;
  access: string;
  refresh: string;
  expires: number;
  enterpriseUrl?: string;
  projectId?: string;
  oauthClientId?: string;
  dpopKey?: StoredDpopKey;
  dpopNonce?: string;
  usage?: AuthAccountUsage;
};

export type StoredAccount = StoredApiKeyAccount | StoredOAuthAccount;

export type ProviderAuthData = {
  activeAccountId: string | null;
  accounts: StoredAccount[];
};

export type StoredMcpOAuth = {
  grantId: string;
  resourceMetadataUrl?: string;
  authorizationServerUrl: string;
  redirectUrl: string;
  clientInformation: OAuthClientInformationMixed;
  tokens: OAuthTokens;
  tokensExpireAt?: number;
};

export type AuthStorageData = {
  providers: Record<string, ProviderAuthData>;
  mcp?: Record<string, StoredMcpOAuth>;
};

export type AuthAccountUsageWindow = {
  name: string;
  usedPercent: number;
  resetAt: number;
  windowSeconds: number;
};

export type AuthAccountUsage = {
  windows: AuthAccountUsageWindow[];
};

export type AuthAccountInfo = {
  provider: string;
  accountId: string;
  email?: string;
  plan?: string;
  credentialExpired: boolean;
  credentialRefreshStatus?: "succeeded" | "failed";
  usage?: AuthAccountUsage;
  usageRefreshStatus?: "succeeded" | "failed";
};
