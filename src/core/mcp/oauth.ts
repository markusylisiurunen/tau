import type { AuthProvider, McpFetch } from "@earendil-works/pi-mcp";
import {
  discoverOAuthServerInfo,
  OAuthError,
  type OAuthTokens,
  parseWwwAuthenticate,
  refreshAuthorization,
  selectResource,
} from "@earendil-works/pi-mcp/oauth";
import { z } from "zod";
import { AuthStorage } from "../auth/auth_storage.js";
import type { StoredMcpOAuth } from "../auth/types.js";
import type { McpClientCredentials } from "../config/mcp.js";
import { limitMcpResponse } from "./limits.js";

export function validateMcpOAuthUrl(value: string | URL): URL {
  const url = new URL(value);
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  ) {
    // Discovery propagates TypeError instead of treating it as missing metadata.
    throw new TypeError("MCP OAuth requires HTTPS except on loopback");
  }
  return url;
}

export const mcpOAuthFetch: McpFetch = async (input, init) => {
  let url = validateMcpOAuthUrl(input);
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    await response.body?.cancel();
    url = validateMcpOAuthUrl(new URL(location, url));
    if (redirects >= 20 || (init?.method && !["GET", "HEAD"].includes(init.method))) {
      throw new TypeError("MCP OAuth request redirect is not allowed");
    }
  }
};

export function parseScopes(scope: string | undefined): string[] {
  if (!scope) return [];
  const scopes = [...new Set(scope.split(" ").filter(Boolean))];
  if (
    scopes.length > 512 ||
    scopes.some((value) => !/^[\x21\x23-\x5b\x5d-\x7e]{1,256}$/.test(value))
  ) {
    throw new Error("Invalid OAuth scopes");
  }
  return scopes;
}

type AuthorizationReason =
  | { kind: "no_saved_authorization" }
  | { kind: "no_refresh_token" }
  | { kind: "authorization_server_changed" }
  | { kind: "insufficient_scope" }
  | {
      kind: "refresh_rejected";
      oauthCode: "invalid_grant" | "invalid_client" | "unauthorized_client";
    }
  | { kind: "unauthorized_after_refresh" };

export class McpAuthError extends Error {}

export class McpOAuthRefreshError extends McpAuthError {
  constructor(
    server: string,
    { detail, retryable }: { detail?: string; retryable?: boolean } = {},
  ) {
    super(
      `failed to refresh MCP authorization for '${server}'${detail ? ` (${detail})` : ""}.${retryable ? " try again later." : ""}`,
    );
    this.name = "McpOAuthRefreshError";
  }
}

export class McpAuthorizationError extends McpAuthError {
  readonly code = "mcp_authorization_required";
  readonly command: string;

  constructor(
    readonly server: string,
    readonly reason: AuthorizationReason,
    readonly scopes: string[] = [],
  ) {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const command = `tau mcp login ${server}${scopes.map((scope) => ` --scope ${quote(scope)}`).join("")}`;
    super(JSON.stringify({ code: "mcp_authorization_required", server, reason, scopes, command }));
    this.name = "McpAuthorizationError";
    this.command = command;
  }
}

export function insufficientScopeError(server: string, scope: string | undefined) {
  return new McpAuthorizationError(server, { kind: "insufficient_scope" }, parseScopes(scope));
}

export function authorizationErrorAfterRefresh(server: string, header: string | null) {
  const challenge = parseWwwAuthenticate(header);
  return challenge.error === "insufficient_scope"
    ? insufficientScopeError(server, challenge.scope)
    : new McpAuthorizationError(server, { kind: "unauthorized_after_refresh" });
}

export class McpOAuthStorage {
  private readonly storage: AuthStorage;

  constructor(path: string) {
    this.storage = new AuthStorage(path);
  }

  read(url: string): StoredMcpOAuth | undefined {
    this.storage.reload();
    const error = this.storage.getInvalidReason();
    if (error) throw new Error(error);
    return this.storage.getData().mcp?.[url];
  }

  save(url: string, value: StoredMcpOAuth | undefined): void {
    this.read(url);
    this.storage.update((data) => {
      if (value) {
        data.mcp ??= {};
        data.mcp[url] = value;
      } else if (data.mcp) delete data.mcp[url];
    });
  }

  async lock<T>(url: string, run: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return await this.storage.withAccountLock("mcp", url, run, signal);
  }
}

export function createMcpAuthProvider(
  server: string,
  url: string,
  storage: McpOAuthStorage,
  signal: AbortSignal,
  staticAuthorization: boolean,
): AuthProvider {
  const refresh = async (
    rejectedToken: string | undefined,
    force: boolean,
    resourceMetadataUrl?: URL,
  ) => {
    const deadline = AbortSignal.timeout(30_000);
    const refreshSignal = AbortSignal.any([signal, deadline]);
    const refreshLocked = async () => {
      const current = storage.read(url);
      if (!current) throw new McpAuthorizationError(server, { kind: "no_saved_authorization" });
      if (force && current.tokens.access_token !== rejectedToken)
        return current.tokens.access_token;
      if (
        !force &&
        (current.tokensExpireAt === undefined || current.tokensExpireAt > Date.now() + 30_000)
      ) {
        return current.tokens.access_token;
      }
      if (!current.tokens.refresh_token)
        throw new McpAuthorizationError(server, { kind: "no_refresh_token" });
      const metadataUrl =
        resourceMetadataUrl ??
        (current.resourceMetadataUrl ? new URL(current.resourceMetadataUrl) : undefined);
      let tokenStatus: number | undefined;
      let tokens: OAuthTokens;
      try {
        const discovered = await discoverOAuthServerInfo(url, {
          resourceMetadataUrl: metadataUrl,
          fetch: mcpOAuthFetch,
          signal: refreshSignal,
        });
        if (discovered.authorizationServerUrl !== current.authorizationServerUrl) {
          if (!discovered.resourceMetadata?.authorization_servers?.length)
            throw new McpOAuthRefreshError(server);
          throw new McpAuthorizationError(server, { kind: "authorization_server_changed" });
        }
        tokens = await refreshAuthorization(discovered.authorizationServerUrl, {
          metadata: discovered.authorizationServerMetadata,
          clientInformation: current.clientInformation,
          resource: selectResource(url, discovered.resourceMetadata),
          refreshToken: current.tokens.refresh_token,
          fetch: async (input, init) => {
            const response = await mcpOAuthFetch(input, init);
            if (!response.ok) tokenStatus = response.status;
            return response;
          },
          signal: refreshSignal,
        });
      } catch (error) {
        refreshSignal.throwIfAborted();
        if (error instanceof McpAuthError) throw error;
        if (
          error instanceof OAuthError &&
          (error.code === "invalid_grant" ||
            error.code === "invalid_client" ||
            error.code === "unauthorized_client")
        ) {
          throw new McpAuthorizationError(server, {
            kind: "refresh_rejected",
            oauthCode: error.code,
          });
        }
        throw new McpOAuthRefreshError(server, {
          ...(tokenStatus === undefined ? {} : { detail: `HTTP ${tokenStatus}` }),
          retryable:
            (error instanceof OAuthError && error.code === "temporarily_unavailable") ||
            tokenStatus === 408 ||
            tokenStatus === 429 ||
            (tokenStatus !== undefined && tokenStatus >= 500),
        });
      }
      refreshSignal.throwIfAborted();
      storage.save(url, {
        grantId: current.grantId,
        ...(metadataUrl ? { resourceMetadataUrl: metadataUrl.href } : {}),
        authorizationServerUrl: current.authorizationServerUrl,
        redirectUrl: current.redirectUrl,
        clientInformation: current.clientInformation,
        tokens: {
          ...tokens,
          scope: tokens.scope ?? current.tokens.scope,
          refresh_token: tokens.refresh_token ?? current.tokens.refresh_token,
        },
        ...(tokens.expires_in === undefined
          ? {}
          : { tokensExpireAt: Date.now() + tokens.expires_in * 1000 }),
      });
      return tokens.access_token;
    };
    try {
      return await storage.lock(url, refreshLocked, refreshSignal);
    } catch (error) {
      if (
        refreshSignal.aborted &&
        (error === refreshSignal.reason ||
          (error instanceof Error &&
            error.name === "AbortError" &&
            error.cause === refreshSignal.reason))
      ) {
        if (deadline.aborted && refreshSignal.reason === deadline.reason) {
          throw new McpOAuthRefreshError(server, { detail: "timed out", retryable: true });
        }
        throw refreshSignal.reason;
      }
      throw error;
    }
  };
  return {
    async token() {
      signal.throwIfAborted();
      if (staticAuthorization) return undefined;
      const current = storage.read(url);
      if (!current) return undefined;
      if (current.tokensExpireAt !== undefined && current.tokensExpireAt <= Date.now() + 30_000) {
        return await refresh(current.tokens.access_token, false);
      }
      return current.tokens.access_token;
    },
    async onUnauthorized(context) {
      const challenge = parseWwwAuthenticate(context.response.headers.get("www-authenticate"));
      if (staticAuthorization)
        throw new Error(
          `MCP server '${server}' rejected its configured Authorization header; update or remove that header before using OAuth login.`,
        );
      if (challenge.error === "insufficient_scope")
        throw insufficientScopeError(server, challenge.scope);
      await refresh(context.token, true, challenge.resourceMetadataUrl);
    },
  };
}

const bearerToken = z.object({
  access_token: z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/),
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.number().positive().optional(),
});

export function createClientCredentialsProvider(
  server: string,
  credentials: McpClientCredentials,
  signal: AbortSignal,
): AuthProvider {
  const endpoint = validateMcpOAuthUrl(credentials.tokenUrl);
  let cached: { token: string; renewAt: number } | undefined;
  let pending: Promise<string> | undefined;

  async function exchange() {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
    });
    if (credentials.scope) body.set("scope", credentials.scope);
    const started = Date.now();
    const response = await mcpOAuthFetch(endpoint, {
      method: "POST",
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new McpAuthError(
        `MCP client credentials exchange for '${server}' failed (HTTP ${response.status})`,
      );
    }
    const parsed = bearerToken.safeParse(
      await limitMcpResponse(response)
        .json()
        .catch(() => null),
    );
    if (!parsed.success)
      throw new McpAuthError(`invalid MCP client credentials response for '${server}'`);
    const { access_token: token, expires_in } = parsed.data;
    const lifetime = expires_in === undefined ? Infinity : expires_in * 1000;
    cached = { token, renewAt: started + lifetime - Math.min(30_000, lifetime / 2) };
    return token;
  }

  return {
    async token() {
      signal.throwIfAborted();
      if (cached && Date.now() < cached.renewAt) return cached.token;
      pending ??= exchange().finally(() => {
        pending = undefined;
      });
      return pending;
    },
    async onUnauthorized({ response, token }) {
      if (
        response.status !== 401 ||
        parseWwwAuthenticate(response.headers.get("www-authenticate")).error ===
          "insufficient_scope"
      )
        throw new McpAuthError(`insufficient MCP client credentials scope for '${server}'`);
      // Pi asks for a token again after a challenge. Another request may already have renewed it.
      if (cached?.token === token) cached = undefined;
    },
  };
}
