import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(process.cwd());
const tscPath = resolve(repoRoot, "node_modules", "typescript", "bin", "tsc");

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

describe("sdk npm pack types", () => {
  it("publishes sdk declarations that compile in a consumer fixture", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "tau-sdk-pack-types-"));

    try {
      const packDir = join(tempRoot, "pack");
      const npmCacheDir = join(tempRoot, "npm-cache");
      mkdirSync(packDir, { recursive: true });
      mkdirSync(npmCacheDir, { recursive: true });

      const packResult = run("npm", ["pack", "--json", "--pack-destination", packDir], {
        env: { ...process.env, npm_config_cache: npmCacheDir },
      });
      expect(packResult.status).toBe(0);

      const packOutput = JSON.parse(packResult.stdout);
      const packEntries = Array.isArray(packOutput) ? packOutput : Object.values(packOutput);
      expect(packEntries.length).toBeGreaterThan(0);
      const packageFilename = packEntries[0]?.filename;
      expect(typeof packageFilename).toBe("string");
      expect(packageFilename.length).toBeGreaterThan(0);
      const packedFiles = new Set(packEntries[0]?.files?.map((file) => file.path) ?? []);
      expect(packedFiles.size).toBeGreaterThan(0);
      expect(packedFiles.has("dist/sdk/errors.js")).toBe(false);
      expect(packedFiles.has("dist/code_mode/index.d.ts")).toBe(true);
      expect(packedFiles.has("dist/core/static/code_mode/sandbox_runner.mjs")).toBe(true);
      expect(packedFiles.has("dist/core/static/tau_docs/index.md")).toBe(true);

      const tarballPath = join(packDir, packageFilename);
      const consumerDir = join(tempRoot, "consumer");
      const installedPackageDir = join(consumerDir, "node_modules", "@markusylisiurunen", "tau");
      mkdirSync(installedPackageDir, { recursive: true });

      const extractResult = run(
        "tar",
        ["-xzf", tarballPath, "-C", installedPackageDir, "--strip-components", "1", "package"],
        { cwd: consumerDir },
      );
      expect(extractResult.status).toBe(0);

      for (const name of ["zod", "typebox"]) {
        symlinkSync(
          join(repoRoot, "node_modules", name),
          join(consumerDir, "node_modules", name),
          "dir",
        );
      }

      const piScope = join(consumerDir, "node_modules", "@earendil-works");
      mkdirSync(piScope, { recursive: true });
      symlinkSync(
        join(repoRoot, "node_modules", "@earendil-works", "pi-ai"),
        join(piScope, "pi-ai"),
        "dir",
      );

      const validFixturePath = join(consumerDir, "valid.ts");
      writeFileSync(
        validFixturePath,
        [
          'import type { SessionProtocolEvent, SessionProtocolFeedbackEvent, SessionProtocolFeedbackTone, SessionProtocolNativeAgent, SessionProtocolSubagentActivitiesEvent, SessionProtocolSnapshot, SessionProtocolTransport, TauSdkClient, TauSdkClientToolContext, TauSdkClientToolDescribeContext, TauSdkCreateSessionInput, TauSdkSessionChange, TauSdkInitializeParams, TauSdkReasoningEffort, TauSdkRequestId, TauSdkSessionExecResult, TauSdkSessionSampleInput, TauSdkSessionSampleResult, TauSdkSessionSetReasoningResult, TauSdkSessionSetAutoCompactThresholdResult, TauSdkSessionIdleReason, TauSdkSessionSendResult, TauSdkReadyMessage, TauSdkTransportClientOptions } from "@markusylisiurunen/tau/sdk";',
          'import { agentSystemPrompt, allEntries, currentEntries, mainAgent, pendingUserText, SESSION_PROTOCOL_VERSION, createTauSdkClient, createTauSdkClientFromTransport, createTauSdkWebSocketClient, getTauUserDisplayText, runTauClientToolCommand, truncateTauClientToolText } from "@markusylisiurunen/tau/sdk";',
          "",
          "const sdkReady: TauSdkReadyMessage = {",
          "  version: SESSION_PROTOCOL_VERSION,",
          '  type: "ready",',
          '  methods: ["initialize", "session.send"],',
          "};",
          "",
          "const transportOptions: TauSdkTransportClientOptions = {",
          '  initialize: { client: { name: "fixture", version: "1" } },',
          "};",
          "",
          "declare const transport: SessionProtocolTransport;",

          "declare const client: TauSdkClient;",
          "const createInput: TauSdkCreateSessionInput = { executionEnvironment: { kind: 'local', cwd: '/repo' }, attributes: { source: 'fixture' } };",
          "const initializeParams: TauSdkInitializeParams = { client: { name: 'fixture', version: '1' } };",
          "const requestId: TauSdkRequestId = 'req-1';",
          "const reasoning: TauSdkReasoningEffort = 'high';",
          "const feedbackTone: SessionProtocolFeedbackTone = 'default';",
          "const feedbackEvent: SessionProtocolFeedbackEvent = { type: 'feedback.notice', title: 'retrying', tone: feedbackTone, presentation: 'footer', durationMs: 3000 };",
          "declare const execResult: TauSdkSessionExecResult;",
          "declare const clientToolContext: TauSdkClientToolContext;",
          "declare const clientToolDescribeContext: TauSdkClientToolDescribeContext;",
          "void clientToolDescribeContext.signal;",
          "// @ts-expect-error describe context has no execution-environment authority",
          "void clientToolDescribeContext.executionEnvironment;",
          "void clientToolContext.agentId;",
          "void clientToolContext.executionEnvironment.exec('pwd');",
          "const clientToolPresentation = { subject: truncateTauClientToolText('subject') };",
          "void clientToolPresentation;",
          "void runTauClientToolCommand({ name: 'fixture', describe: () => ({ subject: 'subject' }), execute: async (_args, context) => (await context.executionEnvironment.exec('pwd')).output });",
          "void runTauClientToolCommand({ name: 'failure', execute: () => ({ ok: false, error: 'failed', presentation: { details: [] } }) });",
          "const sampleInput: TauSdkSessionSampleInput = { context: { systemPrompt: 'system', messages: [{ role: 'system', content: 'instruction', timestamp: 1 }] }, options: {} };",
          "declare const sampleResult: TauSdkSessionSampleResult;",
          "declare const setReasoningResult: TauSdkSessionSetReasoningResult;",
          "declare const snapshot: SessionProtocolSnapshot;",
          "void client.sessions.observe('session-1').then(async (session) => { const result: TauSdkSessionSendResult = await session.send('task', { clientKey: 'key' }); const reason: TauSdkSessionIdleReason | null = await session.waitForIdle(); return [result.messageId, reason?.status]; });",
          "const agent: SessionProtocolNativeAgent = mainAgent(snapshot);",
          "void agent.settings.personaId;",
          "const systemPrompt: string = agentSystemPrompt(agent.prompt);",
          "void allEntries(agent).map(entry => entry.message.role);",
          "void currentEntries(agent).map(entry => entry.id);",
          "void agent.pendingUserMessages.messages.map(pendingUserText);",
          "transport.onSubagentActivities(message => { const events: SessionProtocolSubagentActivitiesEvent[] = message.events; });",
          "const displayText: string = getTauUserDisplayText('<system>hidden</system>\\nvisible');",
          "void client.sessions.observe('id').then((session) => {",
          "  const state: SessionProtocolSnapshot = session.state;",
          "  session.subscribe((next, change: TauSdkSessionChange | null) => {",
          "    if (change?.type === 'events') {",
          "      const events: SessionProtocolEvent[] = change.events;",
          "      for (const event of events) if (event.type === 'context.compacted') void event.throughMessageId;",
          "    } else if (change?.type === 'resync') void change.previous.revision;",
          "    void next.agents[state.sessionId].lifecycle;",
          "  });",
          "  session.onEphemeral(message => { void message.sessionId; });",
          "});",
          "transport.onFailure((error) => { void error.message; });",
          "void client.sessions.observe('session-1').then((session) => session.createEphemeralContext({ instructions: 'review', reasoning }));",
          "void client.sessions.observe('session-1').then((session) => session.submitEphemeralThread({ contextId: 'context-1', threadId: 'thread-1', message: 'review', reasoning }));",
          "void client.sessions.observe('session-1').then((session) => session.sample(sampleInput));",
          "void client.sessions.observe('session-1').then(async (session) => { const result: TauSdkSessionSetAutoCompactThresholdResult = await session.setAutoCompactThreshold(50000); await session.setAutoCompactThreshold(null); return result.settings.effectiveAutoCompactThresholdTokens; });",
          "void createTauSdkClient({ cwd: '/repo', refreshModelCatalog: false });",
          "void createTauSdkClientFromTransport(transport, transportOptions);",
          'void createTauSdkWebSocketClient({ url: "ws://localhost:8787", authToken: "secret" });',

          "void createInput;",
          "void initializeParams;",
          "void requestId;",
          "void reasoning;",
          "void feedbackEvent;",
          "void execResult;",
          "void sampleInput;",
          "void sampleResult;",
          "void setReasoningResult;",
          "void displayText;",
          "void sdkReady;",
          "",
        ].join("\n"),
      );

      const codeModeFixturePath = join(consumerDir, "code-mode.ts");
      writeFileSync(
        codeModeFixturePath,
        [
          'import type { TauCodeModeApi, TauCodeModePersistOutput } from "@markusylisiurunen/tau/code-mode";',
          'import { buildTauCodeModeToolDescription, executeTauCodeMode, runTauCodeModeCommand, truncateTauClientToolText } from "@markusylisiurunen/tau/code-mode";',
          'import { createTauCodeModeClientTool } from "@markusylisiurunen/tau/sdk";',
          "",
          "const api: TauCodeModeApi = { echo: async ([value], context) => ({ value, invocation: context.invocation }) };",
          "const persistOutput: TauCodeModePersistOutput = async (output) => output.contextTruncated ? { path: '/tmp/output' } : undefined;",
          "const definition = { name: 'fixture', documentation: '# Fixture API', api, persistOutput };",
          "const description: string = buildTauCodeModeToolDescription({ name: 'fixture', description: 'Use the fixture API.', timeoutMs: 1000 });",
          "const tool = createTauCodeModeClientTool({ ...definition, description: 'Use the fixture API.' });",
          "void executeTauCodeMode({ ...definition, code: 'import { echo } from \"fixture\"; await echo(1);' });",
          "void description;",
          "void runTauCodeModeCommand(definition);",
          "void truncateTauClientToolText('detail', { maxLines: 1, maxLineChars: 128 });",
          "void tool;",
          "",
        ].join("\n"),
      );

      const invalidFixturePath = join(consumerDir, "invalid.ts");
      writeFileSync(
        invalidFixturePath,
        [
          'import type { TauSdkSessionChange, TauSdkReadyMessage } from "@markusylisiurunen/tau/sdk";',
          "",
          "declare const resync: Extract<TauSdkSessionChange, { type: 'resync' }>;",
          "// @ts-expect-error a resync supplies a snapshot without incremental events",
          "void resync.events;",
          "// @ts-expect-error revisions are numeric",
          'const revision: TauSdkSessionChange["previous"]["revision"] = "1";',
          "// @ts-expect-error only declared protocol methods may be advertised",
          'const method: TauSdkReadyMessage["methods"][number] = "session.unknown";',
          "void revision;",
          "void method;",
          "",
        ].join("\n"),
      );

      const tscArgs = [
        tscPath,
        "--noEmit",
        "--strict",
        "--target",
        "ES2024",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
        "--types",
        "node",
        "--typeRoots",
        resolve(repoRoot, "node_modules", "@types"),
      ];

      const result = run(
        process.execPath,
        [...tscArgs, validFixturePath, codeModeFixturePath, invalidFixturePath],
        { cwd: consumerDir },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
