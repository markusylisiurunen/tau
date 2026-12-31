import {
  type ContentBlock,
  McpAbortError,
  McpAuthRequiredError,
  McpClient,
  type McpFetch,
  type McpRequestOptions,
  McpSessionExpiredError,
  McpTimeoutError,
  StdioTransport,
  StreamableHttpTransport,
  type Tool,
} from "@earendil-works/pi-mcp";
import { parseWwwAuthenticate } from "@earendil-works/pi-mcp/oauth";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { getAuthPath } from "../auth/auth_paths.js";
import type { McpServerConfig, McpServersConfig } from "../config/mcp.js";
import { APP_VERSION } from "../version.js";
import {
  authorizationErrorAfterRefresh,
  createClientCredentialsProvider,
  createMcpAuthProvider,
  insufficientScopeError,
  McpAuthError,
  McpOAuthStorage,
  validateMcpOAuthUrl,
} from "./oauth.js";

const DEFAULT_DISCOVERY_TIMEOUT_MS = 30_000;
const DEFAULT_EXECUTION_TIMEOUT_MS = 300_000;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

interface Connection {
  grantId: string | undefined;
  client: McpClient;
  ready: Promise<McpClient>;
  tools?: Tool[];
  revision: number;
}

/** What the agent is told about one enabled server. */
export type McpServerSummary = { name: string; description?: string };

export class McpManager {
  private readonly servers: McpServersConfig;
  private readonly connections = new Map<string, Connection>();
  private readonly startups = new Set<Promise<McpClient>>();
  private readonly cleanups = new Set<Promise<void>>();
  private readonly authorization = new AbortController();
  private closed = false;
  private closePromise?: Promise<void>;

  constructor(
    servers: McpServersConfig = {},
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly authPath: string = getAuthPath(),
  ) {
    this.servers = structuredClone(servers);
  }

  get available(): boolean {
    return Object.values(this.servers).some((server) => server.enabled !== false);
  }

  listServers(): McpServerSummary[] {
    this.assertOpen();
    return Object.entries(this.servers)
      .filter(([, server]) => server.enabled !== false)
      .map(([name, server]) => ({
        name,
        ...(server.description ? { description: server.description } : {}),
      }));
  }

  async listTools(
    server: string,
    signal: AbortSignal,
  ): Promise<{ instructions?: string; tools: Tool[] }> {
    signal.throwIfAborted();
    const connection = this.getConnection(server);
    const client = await waitForConnection(connection.ready, signal);
    signal.throwIfAborted();
    if (!connection.tools) {
      const revision = connection.revision;
      const tools = await this.request(server, client, () => client.listTools({ signal }));
      if (revision === connection.revision) connection.tools = tools;
      return { ...(client.instructions ? { instructions: client.instructions } : {}), tools };
    }
    return {
      ...(client.instructions ? { instructions: client.instructions } : {}),
      tools: connection.tools,
    };
  }

  async describeTool(server: string, name: string, signal: AbortSignal): Promise<Tool> {
    const { tools } = await this.listTools(server, signal);
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`MCP server '${server}' has no tool '${name}'.`);
    return tool;
  }

  async callTool(server: string, name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const tool = await this.describeTool(server, name, signal);
    if (!Value.Check(tool.inputSchema as TSchema, args)) {
      throw new Error(`Invalid arguments for MCP tool '${server}/${name}'; read its inputSchema.`);
    }
    signal.throwIfAborted();
    const client = await waitForConnection(this.getConnection(server).ready, signal);
    const result = await this.execute(server, client, signal, (options) =>
      client.callTool(name, args, options),
    );
    return {
      content: result.content.map(stripContentMetadata),
      ...(result.structuredContent === undefined
        ? {}
        : { structuredContent: result.structuredContent }),
      isError: result.isError ?? false,
    };
  }

  async listResources(server: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const client = await waitForConnection(this.getConnection(server).ready, signal);
    const resources = await this.request(server, client, () => client.listResources({ signal }));
    return resources.map(({ _meta, ...resource }) => resource);
  }

  async listResourceTemplates(server: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const client = await waitForConnection(this.getConnection(server).ready, signal);
    const templates = await this.request(server, client, () =>
      client.listResourceTemplates({ signal }),
    );
    return templates.map(({ _meta, ...template }) => template);
  }

  async readResource(server: string, uri: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const client = await waitForConnection(this.getConnection(server).ready, signal);
    const result = await this.execute(server, client, signal, (options) =>
      client.readResource(uri, options),
    );
    return {
      contents: result.contents.map(({ _meta, ...content }) => content),
    };
  }

  close(): Promise<void> {
    this.closed = true;
    this.authorization.abort();
    this.closePromise ??= this.closeConnections();
    return this.closePromise;
  }

  private async closeConnections(): Promise<void> {
    const connections = [...this.connections.values()];
    this.connections.clear();
    const results = await Promise.allSettled(
      connections.map(async ({ client, ready }) => {
        await this.closeClient(client);
        await ready.catch(() => {});
      }),
    );
    await Promise.allSettled(this.startups);
    const cleanups = await Promise.allSettled(this.cleanups);
    if ([...results, ...cleanups].some((result) => result.status === "rejected")) {
      throw new Error("failed to close MCP connections");
    }
  }

  private async execute<T>(
    server: string,
    client: McpClient,
    signal: AbortSignal,
    run: (options: McpRequestOptions) => Promise<T>,
  ): Promise<T> {
    const timeoutMs = this.servers[server]!.timeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
    const deadline = AbortSignal.timeout(timeoutMs);
    const executionSignal = AbortSignal.any([signal, deadline]);
    try {
      // Pi's per-request timer would restart on each stateless round.
      return await this.request(server, client, () =>
        run({ signal: executionSignal, timeoutMs: Infinity }),
      );
    } catch (error) {
      if (
        error instanceof McpAbortError &&
        deadline.aborted &&
        executionSignal.reason === deadline.reason
      ) {
        throw new McpTimeoutError(timeoutMs);
      }
      throw error;
    }
  }

  private async request<T>(server: string, client: McpClient, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof McpAuthRequiredError) throw this.authorizationError(server, error);
      if (error instanceof McpSessionExpiredError) await this.closeClient(client);
      throw error;
    }
  }

  private authorizationError(name: string, error: McpAuthRequiredError) {
    const server = this.servers[name];
    if (server?.type === "http" && server.clientCredentials)
      return new McpAuthError(`MCP server '${name}' rejected its client credentials token`);
    return authorizationErrorAfterRefresh(name, error.wwwAuthenticate);
  }

  private closeClient(client: McpClient): Promise<void> {
    const cleanup = client.close();
    this.cleanups.add(cleanup);
    void cleanup.then(
      () => this.cleanups.delete(cleanup),
      () => this.cleanups.delete(cleanup),
    );
    return cleanup;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("MCP connections are closed.");
  }

  private getConnection(name: string): Connection {
    this.assertOpen();
    const server = Object.hasOwn(this.servers, name) ? this.servers[name] : undefined;
    if (!server || server.enabled === false)
      throw new Error(`MCP server '${name}' is unavailable.`);
    const grantId =
      server.type === "http" &&
      !server.clientCredentials &&
      !Object.keys(server.headers ?? {}).some((key) => key.toLowerCase() === "authorization")
        ? new McpOAuthStorage(this.authPath).read(new URL(server.url).href)?.grantId
        : undefined;
    const existing = this.connections.get(name);
    if (existing && existing.client.connectionState !== "closed") {
      if (existing.grantId === grantId) return existing;
      void this.closeClient(existing.client).catch(() => {});
    }
    const client = new McpClient({
      name: "tau",
      version: APP_VERSION,
      requestTimeoutMs: server.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
    });
    const transport = this.createTransport(name, server);
    if (server.type === "stdio") {
      const unsubscribeTransportError = transport.onError(() => {
        // A discarded or malformed reply cannot settle its request safely.
        void this.closeClient(client).catch(() => {});
      });
      client.onClose(unsubscribeTransportError);
    }
    const connection: Connection = {
      grantId,
      client,
      ready: Promise.resolve(client),
      revision: 0,
    };
    this.connections.set(name, connection);
    client.onNotification("notifications/tools/list_changed", () => {
      connection.tools = undefined;
      connection.revision++;
    });
    const timer = setTimeout(() => {
      void this.closeClient(client).catch(() => {});
    }, server.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS);
    connection.ready = client
      .connect(transport)
      .then(
        () => {
          this.assertOpen();
          return client;
        },
        (error) => {
          if (error instanceof McpAuthError) throw error;
          if (error instanceof McpAuthRequiredError) throw this.authorizationError(name, error);
          throw new Error(
            `failed to connect MCP server '${name}'; check its configuration and authentication`,
          );
        },
      )
      .finally(() => clearTimeout(timer));
    this.startups.add(connection.ready);
    // A caller can be cancelled while the shared startup continues to its request deadline.
    void connection.ready.then(
      () => this.startups.delete(connection.ready),
      () => this.startups.delete(connection.ready),
    );
    return connection;
  }

  private createTransport(name: string, server: McpServerConfig) {
    const expand = (values: Record<string, string> = {}) =>
      Object.fromEntries(
        Object.entries(values).map(([key, value]) => [
          key,
          value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, variable: string) => {
            const resolved = this.env[variable];
            if (resolved === undefined)
              throw new Error(`MCP server '${name}' requires environment variable '${variable}'.`);
            return resolved;
          }),
        ]),
      );
    if (server.type === "http") {
      const staticAuthorization = Object.keys(server.headers ?? {}).some(
        (key) => key.toLowerCase() === "authorization",
      );
      if (server.clientCredentials) validateMcpOAuthUrl(server.url);
      return new StreamableHttpTransport({
        url: server.url,
        headers: expand(server.headers),
        authProvider: server.clientCredentials
          ? createClientCredentialsProvider(
              name,
              server.clientCredentials,
              this.authorization.signal,
            )
          : createMcpAuthProvider(
              name,
              new URL(server.url).href,
              new McpOAuthStorage(this.authPath),
              this.authorization.signal,
              staticAuthorization,
            ),
        fetch: boundedFetch(
          name,
          staticAuthorization || !!server.clientCredentials,
          Math.max(
            server.timeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS,
            server.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
          ),
        ),
        maxMessageBytes: MAX_MESSAGE_BYTES,
      });
    }
    return new StdioTransport({
      command: server.command,
      args: server.args,
      cwd: server.cwd,
      env: {
        ...Object.fromEntries(
          Object.entries(this.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
        ...expand(server.env),
      },
      inheritEnv: false,
      maxMessageBytes: MAX_MESSAGE_BYTES,
    });
  }
}

function stripContentMetadata(block: ContentBlock): ContentBlock {
  const { _meta, ...content } = block;
  if (content.type !== "resource") return content;
  const { _meta: resourceMeta, ...resource } = content.resource;
  return { ...content, resource };
}

function boundedFetch(server: string, configuredAuth: boolean, timeoutMs: number): McpFetch {
  return async (input, init) => {
    const signal =
      init?.method === "GET"
        ? init.signal
        : AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(timeoutMs)]);
    const response = await fetch(input, { ...init, signal });
    // Pi drops the challenge from a 403 after its authorization retry.
    if (!configuredAuth && init?.method !== "DELETE" && response.status === 403) {
      const challenge = parseWwwAuthenticate(response.headers.get("www-authenticate"));
      if (challenge.error === "insufficient_scope") {
        await response.body?.cancel().catch(() => {});
        throw insufficientScopeError(server, challenge.scope);
      }
    }
    if (
      !response.body ||
      response.headers.get("content-type")?.split(";")[0]?.trim() === "text/event-stream"
    ) {
      return response;
    }
    let bytes = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > MAX_MESSAGE_BYTES)
            throw new Error("MCP HTTP response exceeded the 16 MiB limit.");
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

function waitForConnection<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
