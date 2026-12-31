import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AVAILABLE } from "../dist/core/agent/capabilities.js";
import { createMcpPackage } from "../dist/core/code_mode/mcp.js";
import { parseMcpServersConfig } from "../dist/core/config/mcp.js";
import { parseMcpCliArgs, runMcpCommand } from "../dist/core/mcp/cli.js";
import { McpManager } from "../dist/core/mcp/manager.js";
import {
  createClientCredentialsProvider,
  createMcpAuthProvider,
  McpAuthError,
  McpAuthorizationError,
  McpOAuthRefreshError,
  McpOAuthStorage,
  mcpOAuthFetch,
} from "../dist/core/mcp/oauth.js";
import { createPackageTool } from "./helpers/code_mode.js";

const mcpPackage = (client) => createMcpPackage(() => client, { availability: AVAILABLE });
const signal = () => new AbortController().signal;

async function fixture({
  challengeOnly = false,
  scopedTools = false,
  metadataScopes = true,
  scopeChallengeStatus = 403,
  scopeChallenge = 'Bearer error="insufficient_scope", scope="dns.write"',
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "tau-mcp-oauth-"));
  const authPath = join(directory, "auth.json");
  const registrations = [];
  const grants = new Map();
  const authorizations = [];
  let exchanges = 0;
  let refreshes = 0;
  let calls = 0;
  let advertise = true;
  let issuer;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const json = (body, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (
      request.url === "/metadata" ||
      (!challengeOnly && request.url.startsWith("/.well-known/oauth-protected-resource"))
    ) {
      return json({
        resource: url,
        authorization_servers: [issuer],
        ...(metadataScopes ? { scopes_supported: ["account.read"] } : {}),
      });
    }
    if (
      request.url === `/.well-known/oauth-authorization-server${challengeOnly ? "/issuer" : ""}`
    ) {
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
        ...(advertise ? { scopes_supported: ["account.read", "dns.write", "offline_access"] } : {}),
      });
    }
    if (request.url === `${challengeOnly ? "/issuer" : ""}/register`) {
      const registration = JSON.parse(text);
      registrations.push(registration);
      return json({ ...registration, client_id: `tau-client-${registrations.length}` });
    }
    if (request.url === `${challengeOnly ? "/issuer" : ""}/token`) {
      const params = new URLSearchParams(text);
      if (params.get("grant_type") === "client_credentials") {
        exchanges++;
        if (params.get("client_id") !== "app" || params.get("client_secret") !== "secret")
          return json({ error: "invalid_client" }, 401);
        const token = `app-${exchanges}`;
        grants.set(token, params.get("scope"));
        return json({ access_token: token, token_type: "Bearer", expires_in: 3600 });
      }
      const refresh = params.get("grant_type") === "refresh_token";
      if (refresh) refreshes++;
      const auth = authorizations.at(-1);
      if (
        !refresh &&
        createHash("sha256").update(params.get("code_verifier")).digest("base64url") !==
          auth.searchParams.get("code_challenge")
      ) {
        return json({ error: "invalid_grant" }, 400);
      }
      const scope = refresh
        ? grants.get(params.get("refresh_token"))
        : auth.searchParams.get("scope");
      if (!scope) return json({ error: "invalid_grant" }, 400);
      const registration = registrations[Number(params.get("client_id").split("-").at(-1)) - 1];
      if (!scope.split(" ").every((value) => registration.scope.split(" ").includes(value))) {
        return json({ error: "invalid_scope" }, 400);
      }
      const access = `access-${grants.size}`;
      const refreshToken = `refresh-${grants.size}`;
      if (refresh) grants.delete(params.get("refresh_token"));
      grants.set(access, scope);
      grants.set(refreshToken, scope);
      return json({
        access_token: access,
        refresh_token: refreshToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope,
      });
    }
    if (request.url === "/mcp") {
      const token = request.headers.authorization?.replace("Bearer ", "");
      const scopes = grants.get(token);
      if (!scopes) {
        response.writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="${new URL(url).origin}${challengeOnly ? "/metadata" : "/.well-known/oauth-protected-resource/mcp"}", scope="account.read"`,
        });
        return response.end();
      }
      if (request.method === "GET" || request.method === "DELETE") {
        response.writeHead(405);
        return response.end();
      }
      const message = JSON.parse(text);
      if (message.method === "tools/call" && !scopes.split(" ").includes("dns.write")) {
        response.writeHead(scopeChallengeStatus, {
          "www-authenticate": scopeChallenge,
        });
        return response.end();
      }
      if (message.id === undefined) {
        response.writeHead(202);
        return response.end();
      }
      let result;
      if (message.method === "initialize")
        result = {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "oauth-test", version: "1" },
        };
      else if (message.method === "tools/list")
        result = {
          tools:
            scopedTools && !scopes.split(" ").includes("dns.write")
              ? []
              : [{ name: "dns", inputSchema: { type: "object" } }],
        };
      else if (message.method === "tools/call") {
        calls++;
        result = { content: [{ type: "text", text: "done" }] };
      }
      return json({ jsonrpc: "2.0", id: message.id, result });
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${server.address().port}`;
  const url = `${issuer}/mcp`;
  if (challengeOnly) issuer += "/issuer";
  const servers = { cloudflare: { type: "http", url } };
  const storage = new McpOAuthStorage(authPath);
  const clients = [];
  return {
    authPath,
    url,
    storage,
    registrations,
    authorizations,
    get exchanges() {
      return exchanges;
    },
    revokeTokens() {
      grants.clear();
    },
    get refreshes() {
      return refreshes;
    },
    get calls() {
      return calls;
    },
    noAdvertisedScopes() {
      advertise = false;
    },
    manager(config = servers) {
      const client = new McpManager(config, {}, authPath);
      clients.push(client);
      return client;
    },
    async login(flags = [], override = {}) {
      const {
        beforeAuthorization = async () => {},
        onAuthorization = async (value) => {
          const auth = new URL(value);
          await beforeAuthorization();
          authorizations.push(auth);
          const callback = new URL(auth.searchParams.get("redirect_uri"));
          callback.searchParams.set("state", auth.searchParams.get("state"));
          callback.searchParams.set("code", "test-code");
          callback.searchParams.set("iss", issuer);
          await fetch(callback);
        },
        ...options
      } = override;
      const controller = new AbortController();
      let authorization;
      try {
        await runMcpCommand({
          command: parseMcpCliArgs(["login", "cloudflare", ...flags]),
          servers,
          authPath,
          ...options,
          signal: AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]),
          log: (message) => {
            const url = message.split("\n").find((line) => line.startsWith("http://"));
            if (url) {
              authorization = onAuthorization(url);
              void authorization.catch((error) => controller.abort(error));
            }
          },
        });
      } finally {
        await authorization;
      }
    },
    async logout(config = servers) {
      await runMcpCommand({
        command: parseMcpCliArgs(["logout", "cloudflare"]),
        servers: config,
        authPath,
        signal: signal(),
        log: () => {},
      });
    },
    async close() {
      await Promise.all(clients.map((client) => client.close()));
      await new Promise((resolve) => server.close(resolve));
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

describe("MCP OAuth", () => {
  it("cancels oversized app token responses before parsing them", async () => {
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(16 * 1024 * 1024));
          controller.enqueue(new Uint8Array(1));
        },
        cancel,
      }),
    );
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    try {
      const provider = createClientCredentialsProvider(
        "app",
        {
          tokenUrl: "https://example.com/token",
          clientId: "app",
          clientSecret: "secret",
        },
        signal(),
      );
      await expect(provider.token()).rejects.toBeInstanceOf(McpAuthError);
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });

  it("reuses client credentials tokens and renews on expiry or rejection without browser login", async () => {
    const fx = await fixture();
    try {
      const app = {
        type: "http",
        url: fx.url,
        clientCredentials: {
          tokenUrl: new URL("/token", fx.url).href,
          clientId: "app",
          clientSecret: "secret",
          scope: "dns.write",
        },
      };
      const { config, errors } = parseMcpServersConfig({ app }, "test");
      expect(errors).toEqual([]);
      await fx.login();
      const grant = fx.storage.read(fx.url);
      expect(grant).toBeDefined();
      const client = fx.manager(config);
      const call = () => client.callTool("app", "dns", {}, signal());
      await call();
      expect(fx.exchanges).toBe(1);
      expect(fx.storage.read(fx.url)).toEqual(grant);
      await fx.logout({ cloudflare: app });
      expect(fx.storage.read(fx.url)).toBeUndefined();
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_590_000);
      try {
        await Promise.all([call(), call()]);
        expect(fx.exchanges).toBe(2);
      } finally {
        clock.mockRestore();
      }
      fx.revokeTokens();
      await call();
      expect(fx.exchanges).toBe(3);
      expect(fx.calls).toBe(4);
      expect(fx.storage.read(fx.url)).toBeUndefined();
      expect(
        parseMcpServersConfig({ app: { ...app, headers: { authorization: "other" } } }, "test")
          .errors,
      ).toHaveLength(1);
      await expect(fx.login([], { servers: { cloudflare: app } })).rejects.toThrow();
      const denied = fx.manager({
        app: { ...app, clientCredentials: { ...app.clientCredentials, scope: "account.read" } },
      });
      const denial = denied.callTool("app", "dns", {}, signal());
      await expect(denial).rejects.toBeInstanceOf(McpAuthError);
      await expect(denial).rejects.not.toHaveProperty("code", "mcp_authorization_required");
      await expect(denial).rejects.not.toHaveProperty("command");
      expect(fx.exchanges).toBe(4);
      expect(fx.calls).toBe(4);
    } finally {
      await fx.close();
    }
  });

  it("reports required scopes, accepts explicit authorization, and reloads credentials without restarting", async () => {
    const fx = await fixture();
    try {
      const client = fx.manager();
      const discovery = await mcpPackage(client).api.searchTools(["dns"], { signal: signal() });
      expect(JSON.parse(discovery.errors[0].error)).toMatchObject({
        code: "mcp_authorization_required",
        server: "cloudflare",
        reason: { kind: "no_saved_authorization" },
        scopes: [],
      });
      await fx.login();
      expect(fx.authorizations[0].searchParams.get("scope")).toBe("account.read");
      await expect(client.callTool("cloudflare", "dns", {}, signal())).rejects.toMatchObject({
        code: "mcp_authorization_required",
        reason: { kind: "insufficient_scope" },
        scopes: ["dns.write"],
      });
      const tool = createPackageTool({}, mcpPackage(client));
      const failure = await tool.execute(
        {
          id: "oauth",
          name: "mcp",
          arguments: {
            timeout: 10_000,
            code: 'import * as mcp from "@tau/mcp"; await mcp.callTool("cloudflare", "dns", {})',
          },
        },
        {
          agentId: "agent",
          turnId: "turn",
          signal: signal(),
          emitActivity: async () => {},
        },
      );
      expect(failure.outcome).toBe("failed");
      expect(JSON.stringify(failure)).toContain("dns.write");
      expect(JSON.stringify(failure)).toContain("mcp_authorization_required");
      expect(fx.calls).toBe(0);
      const persisted = JSON.parse(readFileSync(fx.authPath, "utf8")).mcp[fx.url];
      expect(Object.keys(persisted).sort()).toEqual([
        "authorizationServerUrl",
        "clientInformation",
        "grantId",
        "redirectUrl",
        "resourceMetadataUrl",
        "tokens",
        "tokensExpireAt",
      ]);
      await fx.login(["--scope", "dns.write"]);
      expect(fx.authorizations[1].searchParams.get("scope").split(" ")).toEqual([
        "account.read",
        "dns.write",
      ]);
      expect(fx.registrations).toHaveLength(2);
      expect((await client.callTool("cloudflare", "dns", {}, signal())).isError).toBe(false);
      expect(fx.calls).toBe(1);
      expect(statSync(fx.authPath).mode & 0o777).toBe(0o600);
      await fx.logout();
      await expect(client.callTool("cloudflare", "dns", {}, signal())).rejects.toBeInstanceOf(
        McpAuthorizationError,
      );
    } finally {
      await fx.close();
    }
  });

  it.each([
    { status: 401, scoped: true },
    { status: 403, scoped: true },
    { status: 403, scoped: false },
  ])(
    "handles HTTP $status after refresh (scope challenge: $scoped)",
    async ({ status, scoped }) => {
      const fx = await fixture({
        scopeChallengeStatus: status,
        ...(scoped ? {} : { scopeChallenge: "Bearer" }),
      });
      try {
        await fx.login();
        const client = fx.manager();
        await client.listTools("cloudflare", signal());
        const grant = fx.storage.read(fx.url);
        fx.storage.save(fx.url, { ...grant, tokens: { ...grant.tokens, access_token: "expired" } });
        await expect(client.callTool("cloudflare", "dns", {}, signal())).rejects.toMatchObject(
          scoped
            ? {
                reason: { kind: "insufficient_scope" },
                scopes: ["dns.write"],
                command: "tau mcp login cloudflare --scope 'dns.write'",
              }
            : { name: "McpHttpError", status: 403 },
        );
        expect(fx.refreshes).toBe(1);
        expect(fx.calls).toBe(0);
      } finally {
        await fx.close();
      }
    },
  );

  it("distinguishes rejected credentials, outages, and unclassified refresh failures during discovery", async () => {
    const fx = await fixture();
    const realFetch = globalThis.fetch;
    let spy;
    try {
      await fx.login();
      const grant = fx.storage.read(fx.url);
      fx.storage.save(fx.url, {
        ...grant,
        tokensExpireAt: 0,
        tokens: { ...grant.tokens, refresh_token: "unknown" },
      });
      const discover = async () =>
        (await mcpPackage(fx.manager()).api.searchTools(["dns"], { signal: signal() })).errors[0]
          .error;
      expect(JSON.parse(await discover())).toMatchObject({
        reason: { kind: "refresh_rejected", oauthCode: "invalid_grant" },
        command: "tau mcp login cloudflare",
      });
      let status = 503;
      let body = JSON.stringify({ error: "private-provider-data" });
      spy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation((input, init) =>
          new URL(input).pathname === "/token"
            ? Promise.resolve(new Response(body, { status }))
            : realFetch(input, init),
        );
      const failure = await discover();
      expect(failure).toContain("503");
      expect(failure).not.toContain("private-provider-data");
      expect(failure).not.toContain("tau mcp login");
      expect(failure).toContain("try again later");

      for (const [code, responseBody] of [
        [
          400,
          JSON.stringify({ error: "invalid_request", error_description: "private-provider-data" }),
        ],
        [401, "private-provider-data"],
      ]) {
        status = code;
        body = responseBody;
        const unclassified = await discover();
        expect(unclassified).toContain(`HTTP ${status}`);
        expect(unclassified).not.toMatch(/try again later|tau mcp login|private-provider-data/);
      }
    } finally {
      spy?.mockRestore();
      await fx.close();
    }
  });

  it.each(["refresh deadline", "caller cancellation"])(
    "preserves the cause of %s while waiting for the credential lock",
    async (cause) => {
      const fx = await fixture();
      try {
        await fx.login();
        const grant = fx.storage.read(fx.url);
        fx.storage.save(fx.url, { ...grant, tokensExpireAt: 0 });
        const deadline = new AbortController();
        const caller = new AbortController();
        const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
        try {
          await fx.storage.lock(
            fx.url,
            async () => {
              const provider = createMcpAuthProvider(
                "cloudflare",
                fx.url,
                fx.storage,
                caller.signal,
                false,
              );
              const result = provider.token();
              if (cause === "refresh deadline") {
                deadline.abort(new DOMException("deadline elapsed", "TimeoutError"));
                await expect(result).rejects.toBeInstanceOf(McpOAuthRefreshError);
              } else {
                caller.abort(new Error("cancelled by caller"));
                await expect(result).rejects.toBe(caller.signal.reason);
              }
            },
            signal(),
          );
          expect(fx.refreshes).toBe(0);
        } finally {
          timeout.mockRestore();
        }
      } finally {
        await fx.close();
      }
    },
  );

  it("uses challenge-only scopes for default login while preserving existing grants", async () => {
    const fx = await fixture({ metadataScopes: false });
    try {
      await fx.login();
      expect(fx.storage.read(fx.url).tokens.scope).toBe("account.read");
      await fx.login(["--scope", "dns.write"]);
      await fx.login();
      expect(fx.storage.read(fx.url).tokens.scope.split(" ")).toEqual([
        "account.read",
        "dns.write",
      ]);
    } finally {
      await fx.close();
    }
  });

  it("accepts token rotation during login but rejects replacement or removal of the grant", async () => {
    const fx = await fixture();
    try {
      await fx.login();
      const before = fx.storage.read(fx.url);
      await fx.login(["--scope", "dns.write"], {
        beforeAuthorization: async () => {
          fx.storage.save(fx.url, { ...before, tokensExpireAt: 0 });
          const provider = createMcpAuthProvider("cloudflare", fx.url, fx.storage, signal(), false);
          await provider.token();
          expect(fx.storage.read(fx.url).grantId).toBe(before.grantId);
        },
      });
      expect(fx.refreshes).toBe(1);
      expect(fx.storage.read(fx.url).tokens.scope).toBe("account.read dns.write");
      expect(fx.storage.read(fx.url).grantId).not.toBe(before.grantId);
      const replacement = { ...fx.storage.read(fx.url), grantId: randomUUID() };
      await expect(
        fx.login([], {
          beforeAuthorization: async () => fx.storage.save(fx.url, replacement),
        }),
      ).rejects.toThrow();
      expect(fx.storage.read(fx.url)).toEqual(replacement);
      await expect(
        fx.login([], {
          beforeAuthorization: async () => fx.logout(),
        }),
      ).rejects.toThrow();
      expect(fx.storage.read(fx.url)).toBeUndefined();
    } finally {
      await fx.close();
    }
  });

  it.each(["issuer", "redirect"])(
    "rejects insecure discovery %s before login or refresh can send credentials",
    async (mode) => {
      const fx = await fixture();
      const realFetch = globalThis.fetch;
      let spy;
      try {
        await fx.login();
        const before = fx.storage.read(fx.url);
        fx.storage.save(fx.url, { ...before, tokensExpireAt: 0 });
        spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url = new URL(input);
          if (url.hostname !== "127.0.0.1") throw new Error("unexpected network request");
          if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
            return mode === "issuer"
              ? Response.json({
                  resource: fx.url,
                  authorization_servers: ["http://issuer.example"],
                })
              : new Response(null, {
                  status: 302,
                  headers: { location: "http://issuer.example/metadata" },
                });
          }
          return realFetch(input, init);
        });
        await expect(fx.login()).rejects.toThrow();
        const provider = createMcpAuthProvider("cloudflare", fx.url, fx.storage, signal(), false);
        await expect(provider.token()).rejects.toThrow();
        expect(spy.mock.calls.every(([url]) => new URL(url).hostname === "127.0.0.1")).toBe(true);
        expect(fx.refreshes).toBe(0);
        expect(fx.storage.read(fx.url).tokens).toEqual(before.tokens);
        expect(fx.authorizations).toHaveLength(1);
      } finally {
        spy?.mockRestore();
        await fx.close();
      }
    },
  );

  it("validates every discovery redirect and does not redirect credential POSTs", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(input);
      return new Response(null, {
        status: 307,
        headers: {
          location: url.pathname === "/start" ? "/metadata" : "http://issuer.example/metadata",
        },
      });
    });
    try {
      await expect(mcpOAuthFetch("https://issuer.example/start")).rejects.toThrow();
      expect(spy.mock.calls.map(([url]) => url.href)).toEqual([
        "https://issuer.example/start",
        "https://issuer.example/metadata",
      ]);
      expect(spy.mock.calls.every(([, init]) => init.redirect === "manual")).toBe(true);
      spy.mockClear();
      await expect(
        mcpOAuthFetch("https://issuer.example/start", {
          method: "POST",
          body: "refresh_token=secret",
        }),
      ).rejects.toThrow();
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockClear();
      await expect(mcpOAuthFetch("http://issuer.example/token")).rejects.toThrow();
      await expect(mcpOAuthFetch("ftp://localhost/token")).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("discovers challenge-only metadata and uses it for proactive and reactive refresh", async () => {
    const fx = await fixture({ challengeOnly: true });
    try {
      await fx.login(["--all"]);
      const before = fx.storage.read(fx.url);
      expect(before.authorizationServerUrl).toBe(`${new URL(fx.url).origin}/issuer`);
      fx.storage.save(fx.url, { ...before, tokensExpireAt: 0 });
      const provider = createMcpAuthProvider("cloudflare", fx.url, fx.storage, signal(), false);
      const token = await provider.token();
      expect(fx.refreshes).toBe(1);
      const { resourceMetadataUrl, ...current } = fx.storage.read(fx.url);
      fx.storage.save(fx.url, current);
      await provider.onUnauthorized({
        token,
        response: new Response(null, {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
          },
        }),
      });
      expect(fx.refreshes).toBe(2);
      expect(fx.storage.read(fx.url).resourceMetadataUrl).toBe(resourceMetadataUrl);
    } finally {
      await fx.close();
    }
  });

  it("refreshes the tool catalog after login expands the grant and after logout", async () => {
    const fx = await fixture({ scopedTools: true });
    try {
      await fx.login();
      const client = fx.manager();
      expect((await client.listTools("cloudflare", signal())).tools).toEqual([]);
      const before = fx.storage.read(fx.url);
      const controller = new AbortController();
      await expect(
        fx.login(["--scope", "dns.write"], {
          signal: controller.signal,
          onAuthorization: async () => controller.abort(),
        }),
      ).rejects.toThrow();
      expect(fx.storage.read(fx.url)).toEqual(before);
      await fx.login(["--scope", "dns.write"]);
      expect(
        (await client.listTools("cloudflare", signal())).tools.map((tool) => tool.name),
      ).toEqual(["dns"]);
      expect((await client.callTool("cloudflare", "dns", {}, signal())).isError).toBe(false);
      await fx.login(["--scope", "dns.write"]);
      expect(fx.registrations).toHaveLength(3);
      await fx.logout();
      await expect(client.listTools("cloudflare", signal())).rejects.toBeInstanceOf(
        McpAuthorizationError,
      );
    } finally {
      await fx.close();
    }
  });

  it("requests every advertised scope only with --all, and rejects absent advertisements", async () => {
    const fx = await fixture();
    try {
      await fx.login(["--all"]);
      expect(fx.authorizations[0].searchParams.get("scope").split(" ")).toEqual([
        "account.read",
        "dns.write",
        "offline_access",
      ]);
      fx.noAdvertisedScopes();
      await expect(fx.login(["--all"])).rejects.toThrow();
      expect(fx.authorizations).toHaveLength(1);
    } finally {
      await fx.close();
    }
  });

  it("serializes refreshes across independent managers and keeps rotated credentials", async () => {
    const fx = await fixture();
    try {
      await fx.login(["--all"]);
      const before = fx.storage.read(fx.url);
      fx.storage.save(fx.url, { ...before, tokensExpireAt: 0 });
      const first = fx.manager();
      const second = fx.manager();
      await Promise.all([
        first.listTools("cloudflare", signal()),
        second.listTools("cloudflare", signal()),
      ]);
      expect(fx.refreshes).toBe(1);
      expect(fx.storage.read(fx.url).tokens.refresh_token).not.toBe(before.tokens.refresh_token);
      expect((await first.callTool("cloudflare", "dns", {}, signal())).isError).toBe(false);
    } finally {
      await fx.close();
    }
  });

  it("rejects mismatched issuers without saving credentials and cancels a pending login", async () => {
    const fx = await fixture();
    try {
      await expect(
        fx.login([], {
          onAuthorization: async (value) => {
            const auth = new URL(value);
            const callback = new URL(auth.searchParams.get("redirect_uri"));
            callback.searchParams.set("state", auth.searchParams.get("state"));
            callback.searchParams.set("code", "test-code");
            callback.searchParams.set("iss", "https://wrong.example");
            await fetch(callback);
          },
        }),
      ).rejects.toThrow();
      expect(fx.storage.read(fx.url)).toBeUndefined();
      const controller = new AbortController();
      await expect(
        fx.login([], {
          signal: controller.signal,
          onAuthorization: async () => controller.abort(),
        }),
      ).rejects.toThrow();
      expect(fx.storage.read(fx.url)).toBeUndefined();
    } finally {
      await fx.close();
    }
  });

  it("isolates credentials by URL, respects static headers, and refuses a changed authorization server", async () => {
    const fx = await fixture();
    try {
      await fx.login(["--all"]);
      const other = createMcpAuthProvider("other", `${fx.url}/other`, fx.storage, signal(), false);
      expect(await other.token()).toBeUndefined();
      const explicit = createMcpAuthProvider("cloudflare", fx.url, fx.storage, signal(), true);
      expect(await explicit.token()).toBeUndefined();
      const before = fx.storage.read(fx.url);
      fx.storage.save(fx.url, {
        ...before,
        authorizationServerUrl: "https://old.example",
        tokensExpireAt: 0,
      });
      await expect(fx.manager().listTools("cloudflare", signal())).rejects.toMatchObject({
        reason: { kind: "authorization_server_changed" },
      });
      const realFetch = globalThis.fetch;
      const spy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation((input, init) =>
          new URL(input).pathname.startsWith("/.well-known/oauth-protected-resource")
            ? Promise.resolve(new Response(null, { status: 503 }))
            : realFetch(input, init),
        );
      try {
        await expect(fx.manager().listTools("cloudflare", signal())).rejects.toBeInstanceOf(
          McpOAuthRefreshError,
        );
      } finally {
        spy.mockRestore();
      }
      expect(fx.refreshes).toBe(0);
      expect(fx.storage.read(fx.url).tokens).toEqual(before.tokens);
    } finally {
      await fx.close();
    }
  });
});
